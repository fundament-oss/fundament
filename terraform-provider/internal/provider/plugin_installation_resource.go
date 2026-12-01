package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"connectrpc.com/connect"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/mapplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-log/tflog"

	catalogv1 "github.com/fundament-oss/fundament/marketplace-catalog-api/pkg/proto/gen/catalog/v1"
	organizationv1 "github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1"
	pluginsv1 "github.com/fundament-oss/fundament/plugin-controller/pkg/api/v1"
	"github.com/fundament-oss/fundament/plugin-sdk/pluginruntime"
)

var _ resource.Resource = &PluginInstallationResource{}
var _ resource.ResourceWithConfigure = &PluginInstallationResource{}
var _ resource.ResourceWithImportState = &PluginInstallationResource{}
var _ resource.ResourceWithModifyPlan = &PluginInstallationResource{}

type PluginInstallationResource struct {
	client *FundamentClient
}

type PluginInstallationResourceModel struct {
	ID               types.String `tfsdk:"id"`
	ClusterID        types.String `tfsdk:"cluster_id"`
	OrganizationName types.String `tfsdk:"organization_name"`
	PluginName       types.String `tfsdk:"plugin_name"`
	PluginVersion    types.String `tfsdk:"plugin_version"`
	DefinitionHash   types.String `tfsdk:"definition_hash"`
	Config           types.Map    `tfsdk:"config"`
	Phase            types.String `tfsdk:"phase"`
}

type pluginInstallationMetadata struct {
	Name string `json:"name"`
	// Annotations carries plugins.fundament.io/installed-by on create, so the
	// console can say who installed the plugin.
	Annotations map[string]string `json:"annotations,omitempty"`
}

// pluginDefinitionRef is the immutable, content-addressed pin to the published
// PluginDefinition the installer consented to (FUN-17). The plugin-controller
// resolves the definition by DefinitionHash and materialises the plugin SA's
// RBAC from it.
type pluginDefinitionRef struct {
	OrganizationName string `json:"organizationName"`
	PluginName       string `json:"pluginName"`
	PluginVersion    string `json:"pluginVersion"`
	DefinitionHash   string `json:"definitionHash"`
}

type pluginInstallationSpec struct {
	DefinitionRef pluginDefinitionRef `json:"definitionRef"`
	// Config holds the install-time config the definition's configSchema
	// declares. The plugin-controller validates it against the pinned
	// definition and fails the installation closed on any violation.
	Config map[string]string `json:"config,omitempty"`
}

type pluginInstallationStatus struct {
	Phase   string `json:"phase"`
	Message string `json:"message,omitempty"`
}

const pluginInstallationAPIVersion = "plugins.fundament.io/v1"

// unpinnedPluginVersion is the placeholder plugin_version that means "not
// explicitly pinned" — the provider resolves the latest published definition
// instead. unpinnedDefinitionHash is its hash counterpart. Both are the
// platform-wide placeholders the plugin-controller and console also key off.
const (
	unpinnedPluginVersion  = pluginruntime.UnknownVersion
	unpinnedDefinitionHash = pluginruntime.UnknownHash
)

// definitionHashRegex validates definition_hash: "sha256:" followed by a
// 64-character lowercase hex digest, or the placeholder "sha256:unknown" used
// until the marketplace (FUN-11) supplies real content hashes.
var definitionHashRegex = regexp.MustCompile(`^sha256:([a-f0-9]{64}|unknown)$`)

type pluginInstallationCRD struct {
	APIVersion string                     `json:"apiVersion"`
	Kind       string                     `json:"kind"`
	Metadata   pluginInstallationMetadata `json:"metadata"`
	Spec       pluginInstallationSpec     `json:"spec"`
	Status     pluginInstallationStatus   `json:"status"`
}

// pluginInstallationCreatePayload is used for POST requests; omits status so the
// API server does not receive an empty status object.
type pluginInstallationCreatePayload struct {
	APIVersion string                     `json:"apiVersion"`
	Kind       string                     `json:"kind"`
	Metadata   pluginInstallationMetadata `json:"metadata"`
	Spec       pluginInstallationSpec     `json:"spec"`
}

// configIsEmpty reports whether a config value carries no keys: null, or a
// known map with zero elements. Both spellings serialise to a CR without
// spec.config, so they are the same installation. Unknown is not empty — it
// could resolve to anything.
func configIsEmpty(m types.Map) bool {
	if m.IsUnknown() {
		return false
	}
	return m.IsNull() || len(m.Elements()) == 0
}

// installationName is the CR's metadata.name: a plugin's identity is the pair
// (organization, plugin), and the apiserver enforces that pair's uniqueness
// through the name. The separator is a double dash and neither half may contain
// one, so the pair cannot be confused with a different pair spelling the same
// name.
func installationName(organizationName, pluginName string) string {
	return organizationName + "--" + pluginName
}

func NewPluginInstallationResource() resource.Resource {
	return &PluginInstallationResource{}
}

func (r *PluginInstallationResource) Metadata(ctx context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_plugin_installation"
}

func (r *PluginInstallationResource) Schema(ctx context.Context, req resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages a plugin installation on a Fundament cluster via the kube-api-proxy. " +
			"Create records the user the API key belongs to as the installer, so the console can tell other members who to contact about the plugin. " +
			"Create waits up to 20 minutes for the cluster to reach RUNNING and for the plugin to reach the Running phase. " +
			"Delete waits up to 10 minutes for the plugin to be uninstalled and the installation removed. " +
			"If plugin-controller has not started uninstalling within 2 minutes, Delete warns and leaves the installation for the controller to remove when it runs again. " +
			"Delete is skipped (no-op) when the cluster is not in a state where its Kubernetes API is reachable (e.g. stopped, deleting); the CRD will be removed when the cluster is destroyed.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Description: "Composite identifier in the form {cluster_id}/{organization_name}-{plugin_name}.",
				Computed:    true,
				PlanModifiers: []planmodifier.String{
					stringplanmodifier.UseStateForUnknown(),
				},
			},
			"cluster_id": schema.StringAttribute{
				Description: "The ID of the cluster to install the plugin on. Changing this value forces a replacement.",
				Required:    true,
				PlanModifiers: []planmodifier.String{
					stringplanmodifier.RequiresReplace(),
				},
			},
			"organization_name": schema.StringAttribute{
				Description: "The name of the organization that publishes the plugin. With plugin_name it forms the installation's metadata.name (\"<organization_name>--<plugin_name>\"). Changing this value forces a replacement. On import, this is first guessed by splitting metadata.name on its first dash, then immediately corrected by the following Read from the CR's authoritative definitionRef — so an organization name containing a dash still resolves correctly.",
				Required:    true,
				PlanModifiers: []planmodifier.String{
					stringplanmodifier.RequiresReplace(),
				},
			},
			"plugin_name": schema.StringAttribute{
				Description: "The name of the plugin to install. Must match a plugin published by organization_name in the Fundament catalog. Combined with organization_name to form the installation's metadata.name; used alone as definitionRef.pluginName. Changing this value forces a replacement.",
				Required:    true,
				PlanModifiers: []planmodifier.String{
					stringplanmodifier.RequiresReplace(),
				},
			},
			"plugin_version": schema.StringAttribute{
				Description: "The published version of the plugin definition to pin (definitionRef.pluginVersion). Optional; when omitted the provider pins the latest published version for the plugin. The pin is immutable, so changing this value forces a replacement.",
				Optional:    true,
				Computed:    true,
				PlanModifiers: []planmodifier.String{
					stringplanmodifier.UseStateForUnknown(),
					stringplanmodifier.RequiresReplace(),
				},
			},
			"definition_hash": schema.StringAttribute{
				Description: "The sha256 content hash of the pinned plugin definition (definitionRef.definitionHash), prefixed with \"sha256:\". Optional; when omitted the provider pins the hash of the latest published definition. The pin is immutable, so changing this value forces a replacement.",
				Optional:    true,
				Computed:    true,
				Validators: []validator.String{
					stringvalidator.RegexMatches(definitionHashRegex, "definition_hash must be 'sha256:' followed by a 64-character hex digest (or the placeholder 'sha256:unknown')"),
				},
				PlanModifiers: []planmodifier.String{
					stringplanmodifier.UseStateForUnknown(),
					stringplanmodifier.RequiresReplace(),
				},
			},
			"config": schema.MapAttribute{
				Description: "Install-time configuration for the plugin, as string key/value pairs (spec.config). " +
					"Keys and values must conform to the configSchema declared by the pinned plugin definition; " +
					"the plugin controller rejects undeclared keys and ill-typed values, failing the installation. " +
					"Omitted keys use the definition's defaults. Changing this value forces a replacement, " +
					"except between the two spellings of \"no config\" (omitted and {}), which are equivalent.",
				ElementType: types.StringType,
				Optional:    true,
				PlanModifiers: []planmodifier.Map{
					// null and {} both mean "no config" (the CR omits spec.config
					// either way), so flapping between them — e.g. `config = {}`
					// in HCL against a null state after `terraform import` — must
					// not destroy and recreate a healthy installation.
					mapplanmodifier.RequiresReplaceIf(
						func(ctx context.Context, req planmodifier.MapRequest, resp *mapplanmodifier.RequiresReplaceIfFuncResponse) {
							resp.RequiresReplace = !configIsEmpty(req.StateValue) || !configIsEmpty(req.PlanValue)
						},
						"Replaces the installation unless the change is between the equivalent \"no config\" spellings (null and {}).",
						"Replaces the installation unless the change is between the equivalent \"no config\" spellings (`null` and `{}`).",
					),
				},
			},
			"phase": schema.StringAttribute{
				Description: "The current phase of the plugin installation as reported by the plugin controller.",
				Computed:    true,
			},
		},
	}
}

func (r *PluginInstallationResource) Configure(ctx context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	if req.ProviderData == nil {
		return
	}

	client, ok := req.ProviderData.(*FundamentClient)
	if !ok {
		resp.Diagnostics.AddError(
			"Unexpected Resource Configure Type",
			fmt.Sprintf("Expected *FundamentClient, got: %T. Please report this issue to the provider developers.", req.ProviderData),
		)
		return
	}

	r.client = client
}

func (r *PluginInstallationResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) { //nolint:gocritic // signature set by resource.Resource
	var plan PluginInstallationResourceModel

	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if r.client == nil {
		resp.Diagnostics.AddError("Client Not Configured", "The Fundament client was not configured. Please report this issue to the provider developers.")
		return
	}

	if r.client.KubeProxyURL == "" {
		resp.Diagnostics.AddError(
			"Kube API Proxy Not Configured",
			"kube_api_proxy_url must be set in the provider configuration or via the FUNDAMENT_KUBE_API_PROXY_URL environment variable to manage plugin installations.",
		)
		return
	}

	clusterID := plan.ClusterID.ValueString()
	organizationName := plan.OrganizationName.ValueString()
	pluginName := plan.PluginName.ValueString()
	name := installationName(organizationName, pluginName)

	ctx, cancel := context.WithTimeout(ctx, 20*time.Minute)
	defer cancel()

	pluginVersion, definitionHash, resolve := pinFromPlan(plan.PluginVersion, plan.DefinitionHash)
	if resolve {
		var err error
		pluginVersion, definitionHash, err = r.resolveLatestDefinition(ctx, organizationName, pluginName)
		if err != nil {
			resp.Diagnostics.AddError("Unable to Resolve Plugin Definition", err.Error())
			return
		}
	}
	plan.PluginVersion = types.StringValue(pluginVersion)
	plan.DefinitionHash = types.StringValue(definitionHash)

	tflog.Debug(ctx, "Waiting for cluster to be running before installing plugin", map[string]any{"cluster_id": clusterID})

	if _, err := waitForClusterRunning(ctx, r.client, clusterID, false); err != nil {
		resp.Diagnostics.AddError(
			"Cluster Not Ready",
			fmt.Sprintf("Cluster %q did not reach RUNNING state: %s", clusterID, err.Error()),
		)
		return
	}

	config := map[string]string{}
	if !plan.Config.IsNull() && !plan.Config.IsUnknown() {
		resp.Diagnostics.Append(plan.Config.ElementsAs(ctx, &config, false)...)
		if resp.Diagnostics.HasError() {
			return
		}
	}

	metadata := pluginInstallationMetadata{Name: name}
	// Who installed the plugin is for people to contact, not something the
	// install depends on: a token that does not name a user leaves it out.
	if userID, err := r.client.UserID(ctx); err != nil {
		tflog.Warn(ctx, "Not recording who installed the plugin", map[string]any{"error": err.Error()})
	} else if userID != "" {
		metadata.Annotations = map[string]string{pluginsv1.AnnotationInstalledBy: userID}
	}

	crd := pluginInstallationCreatePayload{
		APIVersion: pluginInstallationAPIVersion,
		Kind:       "PluginInstallation",
		Metadata:   metadata,
		Spec: pluginInstallationSpec{
			DefinitionRef: pluginDefinitionRef{
				OrganizationName: organizationName,
				PluginName:       pluginName,
				PluginVersion:    pluginVersion,
				DefinitionHash:   definitionHash,
			},
			Config: config,
		},
	}

	body, err := json.Marshal(crd)
	if err != nil {
		resp.Diagnostics.AddError("JSON Marshal Error", err.Error())
		return
	}

	postURL := r.listURL(clusterID)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, postURL, bytes.NewReader(body))
	if err != nil {
		resp.Diagnostics.AddError("Unable to Build Request", err.Error())
		return
	}
	httpReq.Header.Set("Content-Type", "application/json")

	httpResp, err := r.client.KubeProxyHTTPClient.Do(httpReq)
	if err != nil {
		resp.Diagnostics.AddError("Unable to Create Plugin Installation", err.Error())
		return
	}
	defer func() { _ = httpResp.Body.Close() }()

	if httpResp.StatusCode == http.StatusConflict {
		conflictBody, _ := io.ReadAll(io.LimitReader(httpResp.Body, 64*1024))
		tflog.Debug(ctx, "Plugin installation POST returned 409, checking existing resource", map[string]any{"body": string(conflictBody)})
		existingCRD, err := r.fetchCRD(ctx, clusterID, name)
		if err != nil {
			resp.Diagnostics.AddError("Unable to Read Existing Plugin Installation on 409", err.Error())
			return
		}
		if existingCRD.Spec.DefinitionRef.PluginVersion != pluginVersion ||
			existingCRD.Spec.DefinitionRef.DefinitionHash != definitionHash ||
			!maps.Equal(existingCRD.Spec.Config, config) {
			resp.Diagnostics.AddError(
				"Plugin Installation Already Exists With Different Configuration",
				fmt.Sprintf("A plugin installation for %q already exists on cluster %q with a different spec "+
					"(existing: version=%q hash=%q; planned: version=%q hash=%q). "+
					"Import it with `terraform import fundament_plugin_installation.<name> %s/%s` or delete it manually.",
					name, clusterID,
					existingCRD.Spec.DefinitionRef.PluginVersion, existingCRD.Spec.DefinitionRef.DefinitionHash,
					pluginVersion, definitionHash,
					clusterID, name),
			)
			return
		}
		tflog.Info(ctx, "Plugin installation already exists with matching spec, treating as idempotent success", map[string]any{"name": name})
	} else if httpResp.StatusCode != http.StatusCreated && httpResp.StatusCode != http.StatusOK {
		respBody, _ := io.ReadAll(io.LimitReader(httpResp.Body, 64*1024))
		resp.Diagnostics.AddError(
			"Unable to Create Plugin Installation",
			fmt.Sprintf("kube-api-proxy returned HTTP %d: %s", httpResp.StatusCode, string(respBody)),
		)
		return
	}

	// Persist partial state now: the CRD exists on the server, so if the wait
	// below fails we must still track the resource — otherwise Terraform treats
	// Create as failed and orphans the CRD (the next apply hits the 409 path).
	plan.ID = types.StringValue(clusterID + "/" + name)
	plan.Phase = types.StringNull()
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}

	tflog.Debug(ctx, "Polling plugin installation until phase is Running", map[string]any{"name": name})

	phase, err := r.waitForPluginRunning(ctx, clusterID, name)
	if err != nil {
		resp.Diagnostics.AddError("Plugin Installation Did Not Reach Running", err.Error())
		return
	}
	plan.Phase = types.StringValue(phase)

	tflog.Info(ctx, "Created plugin installation", map[string]any{"id": plan.ID.ValueString(), "phase": plan.Phase.ValueString()})
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

// pinFromPlan returns the version and hash to pin. resolve is true when no
// version is pinned, so both come from the latest published definition.
func pinFromPlan(version, hash types.String) (string, string, bool) {
	v := version.ValueString()
	if version.IsUnknown() || v == "" || v == unpinnedPluginVersion {
		return "", "", true
	}
	h := hash.ValueString()
	if hash.IsUnknown() || h == "" {
		h = unpinnedDefinitionHash
	}
	return v, h, false
}

// ModifyPlan fails the plan, not the apply, when an unpinned install has no
// install API to resolve its version from.
func (r *PluginInstallationResource) ModifyPlan(ctx context.Context, req resource.ModifyPlanRequest, resp *resource.ModifyPlanResponse) { //nolint:gocritic // signature set by resource.ResourceWithModifyPlan
	if !req.State.Raw.IsNull() || req.Plan.Raw.IsNull() || r.client == nil || r.client.InstallService != nil {
		return
	}
	var version types.String
	resp.Diagnostics.Append(req.Plan.GetAttribute(ctx, path.Root("plugin_version"), &version)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if _, _, resolve := pinFromPlan(version, types.StringUnknown()); resolve {
		resp.Diagnostics.AddAttributeError(path.Root("plugin_version"), "Marketplace Install URL Not Configured",
			"marketplace_install_url (or FUNDAMENT_MARKETPLACE_INSTALL_URL) must be set to install a plugin without a pinned plugin_version.")
	}
}

// resolveLatestDefinition returns the newest published version and its
// definition hash for a plugin, resolved through the marketplace install API.
func (r *PluginInstallationResource) resolveLatestDefinition(ctx context.Context, organizationName, pluginName string) (string, string, error) {
	if r.client.InstallService == nil {
		return "", "", errors.New("marketplace_install_url (or FUNDAMENT_MARKETPLACE_INSTALL_URL) must be set to install a plugin without a pinned plugin_version")
	}
	plugins, err := r.client.InstallService.ListPlugins(ctx, catalogv1.ListPluginsRequest_builder{}.Build())
	if err != nil {
		return "", "", fmt.Errorf("list plugins: %w", err)
	}
	publishers, err := r.client.InstallService.ListPublishers(ctx, catalogv1.ListPublishersRequest_builder{}.Build())
	if err != nil {
		return "", "", fmt.Errorf("list publishers: %w", err)
	}
	publisherNames := make(map[string]string, len(publishers.GetPublishers()))
	for _, p := range publishers.GetPublishers() {
		publisherNames[p.GetId()] = p.GetName()
	}
	for _, p := range plugins.GetPlugins() {
		if p.GetName() != pluginName || publisherNames[p.GetOrganizationId()] != organizationName {
			continue
		}
		versions, err := r.client.InstallService.ListPluginVersions(ctx, catalogv1.ListPluginVersionsRequest_builder{PluginId: p.GetId()}.Build())
		if err != nil {
			return "", "", fmt.Errorf("list plugin versions: %w", err)
		}
		// Newest published first.
		if len(versions.GetVersions()) == 0 {
			return "", "", fmt.Errorf("plugin %q from organization %q has no published definition to install", pluginName, organizationName)
		}
		// Versions published at the same moment have no fixed order, so the
		// listing's latest_version_id decides.
		latest := versions.GetVersions()[0]
		for _, v := range versions.GetVersions() {
			if v.GetId() == p.GetLatestVersionId() {
				latest = v
				break
			}
		}
		return latest.GetVersion(), latest.GetDefinitionHash(), nil
	}
	return "", "", fmt.Errorf("plugin %q from organization %q not found in the Fundament catalog, or it has no published version; to install a draft, pin plugin_version and definition_hash", pluginName, organizationName)
}

func (r *PluginInstallationResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) { //nolint:gocritic // signature set by resource.Resource
	var state PluginInstallationResourceModel

	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if r.client == nil {
		resp.Diagnostics.AddError("Client Not Configured", "The Fundament client was not configured. Please report this issue to the provider developers.")
		return
	}

	if r.client.KubeProxyURL == "" {
		resp.Diagnostics.AddError("Kube API Proxy Not Configured", "kube_api_proxy_url must be set to manage plugin installations.")
		return
	}

	clusterID := state.ClusterID.ValueString()
	name := installationName(state.OrganizationName.ValueString(), state.PluginName.ValueString())

	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()

	// Check whether the cluster's Kubernetes API is reachable before hitting the proxy.
	getClusterReq := organizationv1.GetClusterRequest_builder{
		ClusterId: clusterID,
	}.Build()

	clusterResp, err := r.client.ClusterService.GetCluster(ctx, getClusterReq)
	if err != nil {
		if connect.CodeOf(err) == connect.CodeNotFound {
			tflog.Info(ctx, "Cluster not found, removing plugin installation from state", map[string]any{"cluster_id": clusterID})
			resp.State.RemoveResource(ctx)
			return
		}
		resp.Diagnostics.AddError("Unable to Check Cluster Status Before Reading Plugin Installation", err.Error())
		return
	}

	clusterStatus := clusterResp.GetCluster().GetStatus()
	switch clusterStatus {
	case organizationv1.ClusterStatus_CLUSTER_STATUS_RUNNING,
		organizationv1.ClusterStatus_CLUSTER_STATUS_STARTING,
		organizationv1.ClusterStatus_CLUSTER_STATUS_UPGRADING,
		organizationv1.ClusterStatus_CLUSTER_STATUS_UNHEALTHY:
		// API server is reachable; proceed with read.
	default:
		tflog.Info(ctx, "Cluster Kubernetes API unreachable, skipping plugin installation read", map[string]any{
			"cluster_id": clusterID,
			"status":     clusterStatusToString(clusterStatus),
		})
		return
	}

	crd, err := r.fetchCRD(ctx, clusterID, name)
	if errors.Is(err, errPluginInstallationNotFound) {
		tflog.Info(ctx, "Plugin installation not found, removing from state", map[string]any{"name": name})
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Unable to Read Plugin Installation", err.Error())
		return
	}

	// definitionRef carries the authoritative (organization, plugin) pair, so
	// always take it from here rather than trusting the caller's state — in
	// particular, ImportState's dash-split of metadata.name is only a guess
	// when the organization name itself contains a dash, and this corrects it.
	if crd.Spec.DefinitionRef.OrganizationName != "" {
		state.OrganizationName = types.StringValue(crd.Spec.DefinitionRef.OrganizationName)
	} else {
		state.OrganizationName = types.StringNull()
	}
	if crd.Spec.DefinitionRef.PluginName != "" {
		state.PluginName = types.StringValue(crd.Spec.DefinitionRef.PluginName)
	} else {
		state.PluginName = types.StringNull()
	}

	if crd.Spec.DefinitionRef.PluginVersion != "" {
		state.PluginVersion = types.StringValue(crd.Spec.DefinitionRef.PluginVersion)
	} else {
		state.PluginVersion = types.StringValue(unpinnedPluginVersion)
	}
	if crd.Spec.DefinitionRef.DefinitionHash != "" {
		state.DefinitionHash = types.StringValue(crd.Spec.DefinitionRef.DefinitionHash)
	} else {
		state.DefinitionHash = types.StringValue(unpinnedDefinitionHash)
	}
	switch {
	case len(crd.Spec.Config) > 0:
		configValue, diags := types.MapValueFrom(ctx, types.StringType, crd.Spec.Config)
		resp.Diagnostics.Append(diags...)
		if resp.Diagnostics.HasError() {
			return
		}
		state.Config = configValue
	case !state.Config.IsNull() && len(state.Config.Elements()) == 0:
		// `config = {}` in HCL round-trips: the CR omits an empty config, so
		// keep the empty map rather than flapping to null and forcing a
		// replacement on every refresh.
	default:
		state.Config = types.MapNull(types.StringType)
	}
	if crd.Status.Phase != "" {
		state.Phase = types.StringValue(crd.Status.Phase)
	} else {
		state.Phase = types.StringNull()
	}

	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

// Update is only reachable when config flips between null and {} — the two
// spellings of "no config", which RequiresReplaceIf deliberately does not
// replace on (every other attribute change forces a replacement). The CR is
// identical either way, so just sync the state to the planned spelling.
func (r *PluginInstallationResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) { //nolint:gocritic // signature set by resource.Resource
	var plan, state PluginInstallationResourceModel

	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if !configIsEmpty(state.Config) || !configIsEmpty(plan.Config) {
		resp.Diagnostics.AddError("Update Not Supported", "All plugin_installation attributes require replacement; Update should never be called for anything but the equivalent \"no config\" spellings.")
		return
	}

	state.Config = plan.Config
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *PluginInstallationResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) { //nolint:gocritic // signature set by resource.Resource
	var state PluginInstallationResourceModel

	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if r.client == nil {
		resp.Diagnostics.AddError("Client Not Configured", "The Fundament client was not configured. Please report this issue to the provider developers.")
		return
	}

	if r.client.KubeProxyURL == "" {
		resp.Diagnostics.AddError("Kube API Proxy Not Configured", "kube_api_proxy_url must be set to manage plugin installations.")
		return
	}

	clusterID := state.ClusterID.ValueString()
	name := installationName(state.OrganizationName.ValueString(), state.PluginName.ValueString())

	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()

	// Check whether the cluster is in a state where its Kubernetes API is reachable.
	getClusterReq := organizationv1.GetClusterRequest_builder{
		ClusterId: clusterID,
	}.Build()

	clusterResp, err := r.client.ClusterService.GetCluster(ctx, getClusterReq)
	if err != nil {
		if connect.CodeOf(err) == connect.CodeNotFound {
			tflog.Info(ctx, "Cluster not found, skipping plugin CRD deletion", map[string]any{"cluster_id": clusterID})
			return
		}
		resp.Diagnostics.AddError("Unable to Check Cluster Status Before Plugin Deletion", err.Error())
		return
	}

	clusterStatus := clusterResp.GetCluster().GetStatus()
	switch clusterStatus {
	case organizationv1.ClusterStatus_CLUSTER_STATUS_RUNNING,
		organizationv1.ClusterStatus_CLUSTER_STATUS_STARTING,
		organizationv1.ClusterStatus_CLUSTER_STATUS_UPGRADING,
		organizationv1.ClusterStatus_CLUSTER_STATUS_UNHEALTHY:
		// API server is reachable; proceed with deletion.
	default:
		tflog.Info(ctx, "Cluster Kubernetes API unreachable, skipping CRD deletion", map[string]any{
			"cluster_id": clusterID,
			"status":     clusterStatusToString(clusterStatus),
		})
		return
	}

	deleteURL := r.resourceURL(clusterID, name)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodDelete, deleteURL, http.NoBody)
	if err != nil {
		resp.Diagnostics.AddError("Unable to Build Request", err.Error())
		return
	}

	httpResp, err := r.client.KubeProxyHTTPClient.Do(httpReq)
	if err != nil {
		resp.Diagnostics.AddError("Unable to Delete Plugin Installation", err.Error())
		return
	}
	defer func() { _ = httpResp.Body.Close() }()

	switch httpResp.StatusCode {
	case http.StatusNotFound:
		tflog.Info(ctx, "Plugin installation already gone", map[string]any{"name": name})
	case http.StatusOK, http.StatusAccepted, http.StatusNoContent:
		// Wait out the uninstall, so a replacement does not meet the old installation.
		err := r.waitForPluginGone(ctx, clusterID, name, 5*time.Second, 2*time.Minute)
		if errors.Is(err, errControllerIdle) {
			resp.Diagnostics.AddWarning("Plugin Installation Not Removed",
				err.Error()+". It is removed from state, but stays on the cluster until plugin-controller runs again. "+
					"Creating an installation with the same name fails until then.")
			return
		}
		if err != nil {
			resp.Diagnostics.AddError("Plugin Installation Not Removed", err.Error())
			return
		}
		tflog.Info(ctx, "Deleted plugin installation", map[string]any{"name": name})
	default:
		respBody, _ := io.ReadAll(io.LimitReader(httpResp.Body, 64*1024))
		resp.Diagnostics.AddError("Unable to Delete Plugin Installation", fmt.Sprintf("kube-api-proxy returned HTTP %d: %s", httpResp.StatusCode, string(respBody)))
	}
}

func (r *PluginInstallationResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	clusterID, name, err := parseImportID(req.ID)
	if err != nil {
		resp.Diagnostics.AddError("Invalid Import ID", err.Error())
		return
	}

	// The installation name is "<organization_name>--<plugin_name>". Neither half
	// may contain a double dash, so this split is exact rather than a guess — the
	// Read that Terraform runs after import still overwrites both fields from the
	// CR's authoritative definitionRef.
	organizationName, pluginName, ok := strings.Cut(name, "--")
	if !ok {
		resp.Diagnostics.AddError("Invalid Import ID",
			fmt.Sprintf("installation name must be \"<organization_name>--<plugin_name>\", got: %q", name))
		return
	}

	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), req.ID)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("cluster_id"), clusterID)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("organization_name"), organizationName)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("plugin_name"), pluginName)...)
}

// parseImportID splits a composite import ID of the form
// {cluster_id}/{organization_name}-{plugin_name}.
func parseImportID(id string) (clusterID, name string, err error) {
	parts := strings.SplitN(id, "/", 2)
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", "", fmt.Errorf("import ID must be in the form {cluster_id}/{organization_name}-{plugin_name}, got: %q", id)
	}
	return parts[0], parts[1], nil
}

func (r *PluginInstallationResource) listURL(clusterID string) string {
	return fmt.Sprintf("%s/clusters/%s/apis/%s/plugininstallations",
		strings.TrimRight(r.client.KubeProxyURL, "/"), url.PathEscape(clusterID), pluginInstallationAPIVersion)
}

func (r *PluginInstallationResource) resourceURL(clusterID, name string) string {
	return r.listURL(clusterID) + "/" + url.PathEscape(name)
}

var errPluginInstallationNotFound = errors.New("plugin installation not found")

// fetchCRD performs a GET and returns the parsed CRD, or an error on failure.
// name is the installation's metadata.name ("<organization_name>--<plugin_name>").
func (r *PluginInstallationResource) fetchCRD(ctx context.Context, clusterID, name string) (*pluginInstallationCRD, error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, r.resourceURL(clusterID, name), http.NoBody)
	if err != nil {
		return nil, fmt.Errorf("create request: %w", err)
	}

	httpResp, err := r.client.KubeProxyHTTPClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("get plugin installation: %w", err)
	}
	defer func() { _ = httpResp.Body.Close() }()

	if httpResp.StatusCode == http.StatusNotFound {
		return nil, errPluginInstallationNotFound
	}
	if httpResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(httpResp.Body, 64*1024))
		return nil, fmt.Errorf("kube-api-proxy returned HTTP %d: %s", httpResp.StatusCode, string(body))
	}

	var crd pluginInstallationCRD
	if err := json.NewDecoder(httpResp.Body).Decode(&crd); err != nil {
		return nil, fmt.Errorf("decode plugin installation: %w", err)
	}

	return &crd, nil
}

// classifyPluginPhase maps a plugin installation status phase to a polling
// decision: done signals success (Running), terminal signals an unrecoverable
// phase. Any other phase means keep polling, including Degraded, which is
// retryable: an image pull or scheduling problem can still clear by itself.
func classifyPluginPhase(phase string) (done, terminal bool) {
	switch phase {
	case "Running":
		return true, false
	case "Failed", "Terminating":
		return false, true
	default:
		return false, false
	}
}

// errControllerIdle means plugin-controller has not picked up a deletion.
var errControllerIdle = errors.New("plugin-controller has not started uninstalling")

// waitForPluginGone polls until the installation is gone, which is when the
// controller has finished uninstalling it and deleted its namespace. If the
// phase is still not Terminating after idleAfter, the controller is not
// acting on the deletion and the wait ends with errControllerIdle.
func (r *PluginInstallationResource) waitForPluginGone(ctx context.Context, clusterID, name string, interval, idleAfter time.Duration) error {
	const maxConsecutiveErrors = 5

	lastPhase, lastMessage := "", ""
	idleDeadline := time.Now().Add(idleAfter)

	err := pollWithBackoff(ctx, interval, maxConsecutiveErrors, func(ctx context.Context) (done bool, fatal bool, err error) {
		crdState, err := r.fetchCRD(ctx, clusterID, name)
		if errors.Is(err, errPluginInstallationNotFound) {
			return true, false, nil
		}
		if err != nil {
			return false, false, fmt.Errorf("polling plugin installation removal: %w", err)
		}
		lastPhase, lastMessage = crdState.Status.Phase, crdState.Status.Message
		if lastPhase != "Terminating" && time.Now().After(idleDeadline) {
			return false, true, fmt.Errorf("%w: plugin %q is still in phase %q after %s", errControllerIdle, name, lastPhase, idleAfter)
		}
		return false, false, nil
	})

	return pluginWaitError(ctx, err, name, "to be removed", lastPhase, lastMessage)
}

// pluginWaitError says why a plugin wait ended: its deadline or an
// interruption, with the installation's last phase and message.
func pluginWaitError(ctx context.Context, err error, name, goal, lastPhase, lastMessage string) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(ctx.Err(), context.Canceled):
		return fmt.Errorf("interrupted while waiting for plugin %q %s (last phase: %q, last message: %q): %w", name, goal, lastPhase, lastMessage, ctx.Err())
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return fmt.Errorf("timed out waiting for plugin %q %s (last phase: %q, last message: %q): %w", name, goal, lastPhase, lastMessage, ctx.Err())
	default:
		return err
	}
}

// waitForPluginRunning polls fetchCRD until phase is Running, or a terminal/timeout condition.
// Returns the final phase string on success, or an error.
// Transient fetch errors are retried; only maxConsecutiveErrors consecutive failures are fatal.
func (r *PluginInstallationResource) waitForPluginRunning(ctx context.Context, clusterID, name string) (string, error) {
	const maxConsecutiveErrors = 5

	lastPhase, lastMessage := "", ""

	err := pollWithBackoff(ctx, 10*time.Second, maxConsecutiveErrors, func(ctx context.Context) (done bool, fatal bool, err error) {
		crdState, err := r.fetchCRD(ctx, clusterID, name)
		if err != nil {
			tflog.Debug(ctx, "Transient error polling plugin installation, retrying", map[string]any{
				"name":  name,
				"error": err.Error(),
			})
			return false, false, fmt.Errorf("polling plugin installation status: %w", err)
		}

		lastPhase, lastMessage = crdState.Status.Phase, crdState.Status.Message
		done, terminal := classifyPluginPhase(lastPhase)
		switch {
		case done:
			return true, false, nil
		case terminal:
			return false, true, fmt.Errorf("plugin installation for %q entered phase %q: %s", name, lastPhase, crdState.Status.Message)
		default:
			tflog.Debug(ctx, "Plugin installation not yet running", map[string]any{"name": name, "phase": lastPhase})
			return false, false, nil
		}
	})

	if err := pluginWaitError(ctx, err, name, "to reach Running", lastPhase, lastMessage); err != nil {
		return "", err
	}
	return lastPhase, nil
}

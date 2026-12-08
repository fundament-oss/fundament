//go:generate oapi-codegen -config oapi-codegen-config.yaml ../../openapi.yaml
//go:generate go run ./gen -input ../../openapi.yaml -output openapi.gen.json
package authnhttp

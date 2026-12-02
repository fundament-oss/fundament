// Converts the authn-api OpenAPI document from YAML to JSON, keeping the key
// order of the source, for the copy that authn-api embeds and serves.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"

	"gopkg.in/yaml.v3"
)

func main() {
	input := flag.String("input", "", "path to the OpenAPI YAML document")
	output := flag.String("output", "", "path to the JSON file to write")
	flag.Parse()

	if *input == "" || *output == "" {
		fmt.Fprintln(os.Stderr, "usage: go run ./gen -input openapi.yaml -output openapi.gen.json")
		os.Exit(1)
	}

	if err := run(*input, *output); err != nil {
		fmt.Fprintf(os.Stderr, "openapi yaml to json: %v\n", err)
		os.Exit(1)
	}
}

func run(input, output string) error {
	src, err := os.ReadFile(input) //nolint:gosec // the path comes from the go:generate directive
	if err != nil {
		return fmt.Errorf("read input: %w", err)
	}

	var doc yaml.Node
	if err := yaml.Unmarshal(src, &doc); err != nil {
		return fmt.Errorf("parse yaml: %w", err)
	}

	var compact bytes.Buffer
	if err := writeNode(&compact, &doc); err != nil {
		return err
	}

	var out bytes.Buffer
	if err := json.Indent(&out, compact.Bytes(), "", "  "); err != nil {
		return fmt.Errorf("indent json: %w", err)
	}
	out.WriteByte('\n')

	if err := os.WriteFile(output, out.Bytes(), 0o644); err != nil { //nolint:gosec // a generated file in the repository, readable like the other sources
		return fmt.Errorf("write output: %w", err)
	}
	return nil
}

// writeNode writes n as compact JSON. Mappings keep their key order.
func writeNode(buf *bytes.Buffer, n *yaml.Node) error {
	switch n.Kind {
	case yaml.DocumentNode:
		if len(n.Content) != 1 {
			return errors.New("expected exactly one YAML document")
		}
		return writeNode(buf, n.Content[0])
	case yaml.AliasNode:
		return writeNode(buf, n.Alias)
	case yaml.MappingNode:
		buf.WriteByte('{')
		for i := 0; i < len(n.Content); i += 2 {
			key, value := n.Content[i], n.Content[i+1]
			if key.Kind != yaml.ScalarNode {
				return fmt.Errorf("line %d: mapping key is not a scalar", key.Line)
			}
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeJSON(buf, key.Value); err != nil {
				return err
			}
			buf.WriteByte(':')
			if err := writeNode(buf, value); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
		return nil
	case yaml.SequenceNode:
		buf.WriteByte('[')
		for i, item := range n.Content {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeNode(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
		return nil
	case yaml.ScalarNode:
		var v any
		if err := n.Decode(&v); err != nil {
			return fmt.Errorf("line %d: decode scalar: %w", n.Line, err)
		}
		return writeJSON(buf, v)
	default:
		return fmt.Errorf("line %d: unsupported YAML node kind %d", n.Line, n.Kind)
	}
}

func writeJSON(buf *bytes.Buffer, v any) error {
	var value bytes.Buffer
	enc := json.NewEncoder(&value)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return fmt.Errorf("encode %v: %w", v, err)
	}
	buf.Write(bytes.TrimSuffix(value.Bytes(), []byte("\n")))
	return nil
}

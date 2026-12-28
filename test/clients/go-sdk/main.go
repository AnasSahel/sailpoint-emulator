// Calls every method of SailPoint's Go SDK that needs no arguments. The SDK decodes strictly:
// it refuses an answer that lacks a required field or has an unknown enum value.
package main

import (
	"context"
	"fmt"
	"os"
	"reflect"
	"strings"

	"github.com/hashicorp/go-retryablehttp"
	sailpoint "github.com/sailpoint-oss/golang-sdk/v3"
)

// known tells if a failure is the SDK's own, so that a real tenant would show it as well.
func known(message, method string) bool {
	return strings.Contains(message, "is required and must be specified") || // a query parameter that this test cannot guess
		method == "GetManualDiscoverApplicationsCsvTemplateV1" || // the SDK cannot decode text/csv
		method == "GetParameterStorageSpecificationV1" // SailPoint has renamed the path since this SDK version
}

func main() {
	configuration := sailpoint.NewDefaultConfiguration()
	configuration.Experimental = true
	configuration.HTTPClient = retryablehttp.NewClient()
	configuration.HTTPClient.RetryMax = 0
	configuration.HTTPClient.Logger = nil
	client := reflect.ValueOf(sailpoint.NewAPIClient(configuration)).Elem()

	called := 0
	var failures []string
	for i := range client.NumField() {
		field := client.Type().Field(i)
		if !field.IsExported() || !strings.HasSuffix(field.Name, "API") || client.Field(i).IsNil() {
			continue
		}
		api := client.Field(i)
		for m := range api.NumMethod() {
			name := api.Type().Method(m).Name
			method := api.Method(m)
			if !strings.HasPrefix(name, "Get") && !strings.HasPrefix(name, "List") || strings.HasSuffix(name, "Execute") || method.Type().NumIn() != 1 {
				continue
			}
			called++
			request := method.Call([]reflect.Value{reflect.ValueOf(context.Background())})[0]
			results := request.MethodByName("Execute").Call(nil)
			if err := results[len(results)-1]; !err.IsNil() && !known(fmt.Sprint(err.Interface()), name) {
				failures = append(failures, fmt.Sprintf("%s.%s: %v", field.Name, name, err.Interface()))
			}
		}
	}

	fmt.Printf("called %d, failed %d\n%s\n", called, len(failures), strings.Join(failures, "\n"))
	if len(failures) > 0 || called < 100 {
		os.Exit(1)
	}
}

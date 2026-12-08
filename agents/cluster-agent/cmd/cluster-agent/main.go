// Command cluster-agent runs inside each managed RKE2 cluster. It will report
// capacity and cost, apply namespaces and quotas, and forward runtime security
// findings to the control plane. This stub only prints its version.
package main

import (
	"fmt"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/version"
)

func main() {
	fmt.Println(version.String())
}

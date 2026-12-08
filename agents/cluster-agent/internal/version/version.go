// Package version reports the cluster agent build version.
package version

// Version is set at build time with -ldflags "-X .../internal/version.Version=v1.2.3".
var Version = "dev"

// String returns a printable version label.
func String() string {
	return "launchpad-cluster-agent " + Version
}

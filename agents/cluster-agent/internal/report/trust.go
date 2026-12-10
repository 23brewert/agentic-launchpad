package report

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// DefaultCADir is where the agent manifest mounts the optional launchpad-ca
// ConfigMap. Certificates found there are trusted on top of the system roots.
const DefaultCADir = "/etc/launchpad/ca"

// HTTPClient returns the client the agent uses to call Launchpad. It trusts
// the system roots plus every PEM certificate in caDir, so a Launchpad served
// with a certificate from a private CA works without replacing the image's
// trust store. A missing or empty caDir means system roots only. It returns
// the names of the files it loaded.
func HTTPClient(caDir string) (*http.Client, []string, error) {
	pool, loaded, err := certPool(caDir)
	if err != nil {
		return nil, nil, err
	}
	// No client-wide timeout: each call sets its own (Client.Do), so the
	// long poll for work can stay open longer than a status report.
	client := &http.Client{}
	if len(loaded) == 0 {
		return client, nil, nil
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool}
	client.Transport = transport
	return client, loaded, nil
}

func certPool(dir string) (*x509.CertPool, []string, error) {
	if dir == "" {
		return nil, nil, nil
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, fmt.Errorf("reading CA directory %s: %w", dir, err)
	}
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	var loaded []string
	for _, e := range entries {
		name := e.Name()
		// ConfigMap volumes hold ..data and timestamped directories next to
		// the key files; the keys themselves are symlinks into them.
		if strings.HasPrefix(name, ".") {
			continue
		}
		path := filepath.Join(dir, name)
		info, err := os.Stat(path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		pem, err := os.ReadFile(path)
		if err != nil {
			return nil, nil, fmt.Errorf("reading CA file %s: %w", path, err)
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, nil, fmt.Errorf("CA file %s holds no PEM certificate", path)
		}
		loaded = append(loaded, name)
	}
	sort.Strings(loaded)
	return pool, loaded, nil
}

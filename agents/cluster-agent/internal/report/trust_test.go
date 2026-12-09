package report

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHTTPClientTrustsCAFromDirectory(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	// Without the CA the server's certificate is unknown.
	plain, loaded, err := HTTPClient(filepath.Join(t.TempDir(), "missing"))
	if err != nil || len(loaded) != 0 {
		t.Fatalf("missing dir: %v %v", loaded, err)
	}
	if _, err := plain.Get(srv.URL); err == nil {
		t.Fatal("expected an unknown authority error without the CA")
	}

	dir := t.TempDir()
	cert := srv.Certificate()
	writePEM(t, filepath.Join(dir, "ca.crt"), cert.Raw)
	// ConfigMap volumes carry hidden bookkeeping entries; they are skipped.
	if err := os.Mkdir(filepath.Join(dir, "..data"), 0o755); err != nil {
		t.Fatal(err)
	}
	client, loaded, err := HTTPClient(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded) != 1 || loaded[0] != "ca.crt" {
		t.Fatalf("loaded %v", loaded)
	}
	resp, err := client.Get(srv.URL)
	if err != nil {
		t.Fatalf("with the CA: %v", err)
	}
	resp.Body.Close()
}

func TestHTTPClientEmptyDirectoryUsesSystemRoots(t *testing.T) {
	client, loaded, err := HTTPClient(t.TempDir())
	if err != nil || len(loaded) != 0 || client.Transport != nil {
		t.Fatalf("got %v %v %v", client.Transport, loaded, err)
	}
}

func TestHTTPClientRejectsFileWithoutCertificate(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "ca.crt"), []byte("not a certificate"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := HTTPClient(dir); err == nil {
		t.Fatal("expected an error for a file without a certificate")
	}
}

func TestHTTPClientLoadsSeveralFiles(t *testing.T) {
	dir := t.TempDir()
	writePEM(t, filepath.Join(dir, "root.pem"), selfSigned(t))
	writePEM(t, filepath.Join(dir, "intermediate.crt"), selfSigned(t))
	_, loaded, err := HTTPClient(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded) != 2 || loaded[0] != "intermediate.crt" || loaded[1] != "root.pem" {
		t.Fatalf("loaded %v", loaded)
	}
}

func writePEM(t *testing.T, path string, der []byte) {
	t.Helper()
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
}

func selfSigned(t *testing.T) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Example Root CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return der
}

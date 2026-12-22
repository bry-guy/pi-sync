package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHealthAndRemovedReplicaRoutes(t *testing.T) {
	srv := New()
	defer srv.Close()
	srv.Token = "host-secret"
	srv.RemoteToken = "ctrl-secret"

	ts := httptest.NewServer(srv)
	defer ts.Close()

	res, err := http.Get(ts.URL + "/v1/health")
	if err != nil {
		t.Fatalf("health request failed: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for /v1/health, got %d", res.StatusCode)
	}
	var health struct {
		Status  string `json:"status"`
		BuildID string `json:"buildId"`
	}
	if err := json.NewDecoder(res.Body).Decode(&health); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	if health.Status != "ok" || health.BuildID == "" {
		t.Fatalf("unexpected health payload: %+v", health)
	}

	// Legacy replica-sync routes are removed and must return 404.
	for _, path := range []string{"/v1/sessions", "/v1/projects", "/v1/usage"} {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		req.Header.Set("Authorization", "Bearer host-secret")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s failed: %v", path, err)
		}
		r.Body.Close()
		if r.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 for removed route %s, got %d", path, r.StatusCode)
		}
	}

	// Controller remote routes require RemoteToken.
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/remote/sessions", nil)
	req.Header.Set("Authorization", "Bearer ctrl-secret")
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /v1/remote/sessions failed: %v", err)
	}
	r.Body.Close()
	if r.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for /v1/remote/sessions, got %d", r.StatusCode)
	}
}

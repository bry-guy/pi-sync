package api

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/bry-guy/pi-sync/internal/remote"
)

// BuildID is the source revision the daemon was built from; set with -ldflags -X at image build time.
var BuildID = "unknown"

type Server struct {
	remote *remote.Relay
	// Token, when set, is required as "Authorization: Bearer <token>" on remote host routes.
	Token string
	// RemoteToken, when set, enables /v1/remote/* and is required on controller routes (never given to workers).
	RemoteToken string
}

func New() *Server {
	return &Server{remote: remote.New()}
}

func (s *Server) Close() {
	if s.remote != nil {
		s.remote.Close()
	}
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.URL.Path == "/v1/health" {
		if r.Method != http.MethodGet {
			s.writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method is not supported")
			return
		}
		s.writeJSON(w, http.StatusOK, map[string]any{
			"status":  "ok",
			"buildId": BuildID,
		})
		return
	}
	if strings.HasPrefix(r.URL.Path, "/v1/remote/") {
		s.remote.ServeHTTP(w, r, s.Token, s.RemoteToken)
		return
	}
	s.writeError(w, http.StatusNotFound, "not_found", "resource not found")
}

func (s *Server) writeError(w http.ResponseWriter, status int, code, message string) {
	s.writeJSON(w, status, map[string]any{
		"error":   code,
		"message": message,
	})
}

func (s *Server) writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

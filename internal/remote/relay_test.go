package remote

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func newTestRelay(t *testing.T, syncTok, remoteTok string) (*Relay, *httptest.Server) {
	t.Helper()
	relay := New()
	relay.RPCTimeout = 2 * time.Second
	relay.PingEvery = 10 * time.Second
	t.Cleanup(relay.Close)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		relay.ServeHTTP(w, r, syncTok, remoteTok)
	}))
	t.Cleanup(ts.Close)
	return relay, ts
}

func doJSON(t *testing.T, method, url, token string, body any) *http.Response {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	return res
}

type sseEvent struct {
	id    string
	event string
	data  string
}

func readSSEEvent(t *testing.T, br *bufio.Reader) sseEvent {
	t.Helper()
	var ev sseEvent
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read SSE: %v", err)
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			if ev.event != "" || ev.data != "" {
				return ev
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if v, ok := strings.CutPrefix(line, "id: "); ok {
			ev.id = v
		} else if v, ok := strings.CutPrefix(line, "event: "); ok {
			ev.event = v
		} else if v, ok := strings.CutPrefix(line, "data: "); ok {
			ev.data = v
		}
	}
}

func TestRelayAuthSplitAndDisabled(t *testing.T) {
	_, disabled := newTestRelay(t, "sync-tok", "")
	res := doJSON(t, http.MethodGet, disabled.URL+"/v1/remote/sessions", "any", nil)
	res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 when remoteToken is empty, got %d", res.StatusCode)
	}

	_, ts := newTestRelay(t, "sync-tok", "remote-tok")
	// Wrong tokens must be rejected.
	r1 := doJSON(t, http.MethodGet, ts.URL+"/v1/remote/sessions", "sync-tok", nil)
	r1.Body.Close()
	if r1.StatusCode != http.StatusUnauthorized {
		t.Fatalf("controller route accepted sync token: %d", r1.StatusCode)
	}
	r2 := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/host/register", "remote-tok", map[string]any{
		"sessionId": "s1", "hostId": "h1", "device": "tau",
	})
	r2.Body.Close()
	if r2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("host route accepted remote token: %d", r2.StatusCode)
	}
}

func TestSessionProjectMetadataAndRPC(t *testing.T) {
	_, ts := newTestRelay(t, "sync-tok", "remote-tok")

	reg := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/host/register", "sync-tok", map[string]any{
		"sessionId": "s1",
		"hostId":    "h1",
		"device":    "tau",
		"cwd":       "/home/pi/.pi/agent/pi-projects/pi-web-ecosystem",
		"project":   "pi-web-ecosystem",
		"title":     "Work",
		"streaming": false,
	})
	defer reg.Body.Close()
	if reg.StatusCode != http.StatusOK {
		t.Fatalf("register status %d", reg.StatusCode)
	}

	list := doJSON(t, http.MethodGet, ts.URL+"/v1/remote/sessions", "remote-tok", nil)
	defer list.Body.Close()
	var payload struct {
		Sessions []SessionMeta `json:"sessions"`
	}
	if err := json.NewDecoder(list.Body).Decode(&payload); err != nil {
		t.Fatalf("decode sessions: %v", err)
	}
	if len(payload.Sessions) != 1 || payload.Sessions[0].Project != "pi-web-ecosystem" {
		t.Fatalf("expected project metadata on session, got %+v", payload.Sessions)
	}

	// Host polls and answers a transcript RPC.
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		poll := doJSON(t, http.MethodGet, ts.URL+"/v1/remote/host/poll?hostId=h1&wait=5", "sync-tok", nil)
		defer poll.Body.Close()
		var pr struct {
			Commands []Command `json:"commands"`
		}
		if err := json.NewDecoder(poll.Body).Decode(&pr); err != nil {
			return
		}
		if len(pr.Commands) != 1 || pr.Commands[0].Type != "transcript" {
			return
		}
		rep := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/host/reply", "sync-tok", map[string]any{
			"hostId": "h1",
			"reqId":  pr.Commands[0].ReqID,
			"status": 200,
			"body":   map[string]any{"sessionId": "s1", "project": "pi-web-ecosystem", "entries": []any{}},
		})
		rep.Body.Close()
	}()

	time.Sleep(40 * time.Millisecond)
	tr := doJSON(t, http.MethodGet, ts.URL+"/v1/remote/sessions/s1/transcript", "remote-tok", nil)
	defer tr.Body.Close()
	if tr.StatusCode != http.StatusOK {
		t.Fatalf("transcript status %d", tr.StatusCode)
	}
	wg.Wait()
}

func TestMachineRegistrationSSEAndRPCs(t *testing.T) {
	relay, ts := newTestRelay(t, "sync-tok", "remote-tok")

	// Open SSE stream as controller.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/v1/remote/events", nil)
	req.Header.Set("Authorization", "Bearer remote-tok")
	sseRes, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("open SSE: %v", err)
	}
	defer sseRes.Body.Close()
	br := bufio.NewReader(sseRes.Body)

	// Initial snapshots: machines then sessions.
	ev1 := readSSEEvent(t, br)
	ev2 := readSSEEvent(t, br)
	if ev1.event != "machines" || ev2.event != "sessions" {
		t.Fatalf("expected machines then sessions, got %q then %q", ev1.event, ev2.event)
	}

	// Register machine daemon "tau".
	mReg := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/host/machine", "sync-tok", map[string]any{
		"hostId":       "m-tau-1",
		"device":       "tau",
		"capabilities": map[string]bool{"history": true, "spawn": true, "resume": true},
		"projects":     []map[string]string{{"name": "pi-web-ecosystem", "path": "/home/pi/.pi/agent/pi-projects/pi-web-ecosystem"}},
	})
	mReg.Body.Close()
	if mReg.StatusCode != http.StatusOK {
		t.Fatalf("machine register status %d", mReg.StatusCode)
	}

	ev3 := readSSEEvent(t, br)
	if ev3.event != "machines" || !strings.Contains(ev3.data, `"device":"tau"`) {
		t.Fatalf("expected machines SSE update for tau, got %+v", ev3)
	}

	// GET /v1/remote/machines lists tau.
	list := doJSON(t, http.MethodGet, ts.URL+"/v1/remote/machines", "remote-tok", nil)
	var ml struct {
		Machines []MachineMeta `json:"machines"`
	}
	_ = json.NewDecoder(list.Body).Decode(&ml)
	list.Body.Close()
	if len(ml.Machines) != 1 || ml.Machines[0].Device != "tau" || !ml.Machines[0].Capabilities.Spawn {
		t.Fatalf("unexpected machines list: %+v", ml.Machines)
	}

	// Machine host polls and handles history, transcript, spawn, resume.
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 4; i++ {
			poll := doJSON(t, http.MethodGet, ts.URL+"/v1/remote/host/poll?hostId=m-tau-1&wait=5", "sync-tok", nil)
			var pr struct {
				Commands []Command `json:"commands"`
			}
			_ = json.NewDecoder(poll.Body).Decode(&pr)
			poll.Body.Close()
			for _, cmd := range pr.Commands {
				var status = 200
				var body any = map[string]any{"ok": true, "cmd": cmd.Type, "payload": cmd.Payload}
				if cmd.Type == "machine_spawn" {
					status = 201
					body = map[string]any{"ok": true, "sessionId": "new-sess-1"}
				}
				rep := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/host/reply", "sync-tok", map[string]any{
					"hostId": "m-tau-1",
					"reqId":  cmd.ReqID,
					"status": status,
					"body":   body,
				})
				rep.Body.Close()
			}
		}
	}()

	time.Sleep(40 * time.Millisecond)

	// 1. History
	hRes := doJSON(t, http.MethodGet, ts.URL+"/v1/remote/machines/tau/history?project=pi-web-ecosystem&limit=20", "remote-tok", nil)
	hBody, _ := io.ReadAll(hRes.Body)
	hRes.Body.Close()
	if hRes.StatusCode != 200 || !strings.Contains(string(hBody), `"machine_history"`) || !strings.Contains(string(hBody), `"pi-web-ecosystem"`) {
		t.Fatalf("unexpected history response: %d %s", hRes.StatusCode, string(hBody))
	}

	// 2. History transcript
	tRes := doJSON(t, http.MethodGet, ts.URL+"/v1/remote/machines/tau/history/old-1/transcript", "remote-tok", nil)
	tBody, _ := io.ReadAll(tRes.Body)
	tRes.Body.Close()
	if tRes.StatusCode != 200 || !strings.Contains(string(tBody), `"old-1"`) {
		t.Fatalf("unexpected transcript response: %d %s", tRes.StatusCode, string(tBody))
	}

	// 3. Spawn
	sRes := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/machines/tau/spawn", "remote-tok", map[string]any{
		"project": "pi-web-ecosystem",
	})
	sBody, _ := io.ReadAll(sRes.Body)
	sRes.Body.Close()
	if sRes.StatusCode != 201 || !strings.Contains(string(sBody), `"new-sess-1"`) {
		t.Fatalf("unexpected spawn response: %d %s", sRes.StatusCode, string(sBody))
	}

	// 4. Resume
	rRes := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/machines/tau/resume", "remote-tok", map[string]any{
		"sessionId": "old-1",
	})
	rBody, _ := io.ReadAll(rRes.Body)
	rRes.Body.Close()
	if rRes.StatusCode != 200 || !strings.Contains(string(rBody), `"machine_resume"`) {
		t.Fatalf("unexpected resume response: %d %s", rRes.StatusCode, string(rBody))
	}
	<-done

	// Re-registering same device with new hostId cleanly replaces the old daemon.
	mReg2 := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/host/machine", "sync-tok", map[string]any{
		"hostId":       "m-tau-2",
		"device":       "tau",
		"capabilities": map[string]bool{"history": true, "spawn": false, "resume": false},
	})
	mReg2.Body.Close()
	if mReg2.StatusCode != 200 {
		t.Fatalf("re-register status %d", mReg2.StatusCode)
	}
	_ = readSSEEvent(t, br)

	// Sweep expires idle machine host.
	now := time.Now().Add(DefaultHostTTL + time.Second)
	relay.mu.Lock()
	relay.now = func() time.Time { return now }
	relay.mu.Unlock()
	relay.Sweep()

	evGone := readSSEEvent(t, br)
	if evGone.event != "machines" || evGone.data != `{"machines":[]}` {
		t.Fatalf("expected empty machines after sweep, got %+v", evGone)
	}

	// Polling after being swept must return 410 Gone so the host re-registers instead of polling an empty state forever.
	stalePoll := doJSON(t, http.MethodGet, ts.URL+"/v1/remote/host/poll?hostId=m-tau-2&wait=1", "sync-tok", nil)
	stalePoll.Body.Close()
	if stalePoll.StatusCode != http.StatusGone {
		t.Fatalf("expected 410 Gone for swept host poll, got %d", stalePoll.StatusCode)
	}
	relay.mu.Lock()
	_, ghostExists := relay.hosts["m-tau-2"]
	relay.mu.Unlock()
	if ghostExists {
		t.Fatalf("stale poll must not recreate an unregistered host entry")
	}
}

func TestEventReplayAndResync(t *testing.T) {
	_, ts := newTestRelay(t, "sync-tok", "remote-tok")

	reg := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/host/register", "sync-tok", map[string]any{
		"sessionId": "s1", "hostId": "h1", "device": "tau",
	})
	reg.Body.Close()

	// Push 3 numbered events.
	evReq := doJSON(t, http.MethodPost, ts.URL+"/v1/remote/host/events", "sync-tok", map[string]any{
		"hostId":    "h1",
		"sessionId": "s1",
		"epoch":     "ep1",
		"events": []map[string]any{
			{"seq": 1, "type": "text_delta", "delta": "a"},
			{"seq": 2, "type": "text_delta", "delta": "b"},
			{"seq": 3, "type": "text_delta", "delta": "c"},
		},
	})
	evReq.Body.Close()
	if evReq.StatusCode != 200 {
		t.Fatalf("push events status %d", evReq.StatusCode)
	}

	// Connect with an unknown Last-Event-ID -> gets resync event.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/v1/remote/events", nil)
	req.Header.Set("Authorization", "Bearer remote-tok")
	req.Header.Set("Last-Event-ID", "old-epoch-99")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("connect SSE: %v", err)
	}
	defer res.Body.Close()
	br := bufio.NewReader(res.Body)
	first := readSSEEvent(t, br)
	if first.event != "resync" {
		t.Fatalf("expected resync event, got %+v", first)
	}
}

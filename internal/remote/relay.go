package remote

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	DefaultHostTTL    = 35 * time.Second
	DefaultPollWait   = 20 * time.Second
	MaxPollWait       = 20 * time.Second
	DefaultRPCTimeout = 15 * time.Second
	SSEPingInterval   = 15 * time.Second
	maxRegisterBytes  = 256 << 10
	maxEventsBytes    = 2 << 20
	maxReplyBytes     = 16 << 20
	maxCommandBytes   = 10 << 20
	subscriberBufSize = 256
	// The relay keeps the latest session events so a reader that reconnects gets what it missed.
	replayMaxEvents = 4096
	replayMaxBytes  = 4 << 20
)

// SessionMeta describes a live remote-controlled session on a connected host.
type SessionMeta struct {
	SessionID       string          `json:"sessionId"`
	HostID          string          `json:"hostId"`
	Device          string          `json:"device"`
	Cwd             string          `json:"cwd"`
	Project         string          `json:"project,omitempty"`
	Title           string          `json:"title,omitempty"`
	Model           string          `json:"model,omitempty"`
	ThinkingLevel   string          `json:"thinkingLevel,omitempty"`
	ThinkingLevels  []string        `json:"thinkingLevels,omitempty"`
	Context         json.RawMessage `json:"context,omitempty"`
	Streaming       bool            `json:"streaming"`
	WaitingDialog   string          `json:"waitingDialog,omitempty"`
	PendingQuestion json.RawMessage `json:"pendingQuestion,omitempty"`
	// Epoch and Seq name the last numbered event relayed for this session (the host numbers them).
	Epoch     string    `json:"epoch,omitempty"`
	Seq       uint64    `json:"seq,omitempty"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// MachineCapabilities advertises what a connected pi-sync-host daemon supports.
type MachineCapabilities struct {
	History bool `json:"history"`
	Spawn   bool `json:"spawn"`
	Resume  bool `json:"resume"`
}

// MachineProject describes a registered pi project available on a machine.
type MachineProject struct {
	Name string `json:"name"`
	Path string `json:"path,omitempty"`
}

// MachineMeta describes a connected pi-sync-host daemon on a machine (e.g. tau, macbookpro).
type MachineMeta struct {
	HostID       string              `json:"hostId"`
	Device       string              `json:"device"`
	Capabilities MachineCapabilities `json:"capabilities"`
	Projects     []MachineProject    `json:"projects,omitempty"`
	UpdatedAt    time.Time           `json:"updatedAt"`
}

// Command is an RPC request dispatched from a controller to the owning host.
type Command struct {
	ReqID     string          `json:"reqId"`
	SessionID string          `json:"sessionId,omitempty"`
	Type      string          `json:"type"` // session: "transcript"|"message"|"stop"|"answer_question"|"set_thinking"|"set_model"|"close"; machine: "machine_history"|"machine_transcript"|"machine_spawn"|"machine_resume"
	Payload   json.RawMessage `json:"payload,omitempty"`
}

type hostReply struct {
	HostID string          `json:"hostId"`
	ReqID  string          `json:"reqId"`
	Status int             `json:"status"`
	Body   json.RawMessage `json:"body,omitempty"`
}

type sseMessage struct {
	event string
	data  []byte
	// id is the stream position of a session event ("<relay epoch>-<n>"); empty for everything else.
	id string
}

type replayEntry struct {
	n   uint64
	msg sseMessage
}

type subscriber struct {
	ch chan sseMessage
}

type hostState struct {
	id       string
	lastSeen time.Time
	polling  int
	sessions map[string]SessionMeta
	machine  *MachineMeta
	commands []Command
	notify   chan struct{}
}

type pendingRPC struct {
	hostID    string
	sessionID string
	machine   bool
	reply     chan hostReply
}

// Relay is a stateless in-memory broker between machine/session hosts and pi-web controllers.
// Nothing is persisted to disk; presence is derived strictly from active host polling.
type Relay struct {
	HostTTL    time.Duration
	RPCTimeout time.Duration
	PingEvery  time.Duration

	mu          sync.Mutex
	hosts       map[string]*hostState
	bySession   map[string]string // sessionId -> hostId
	byMachine   map[string]string // device -> hostId
	pending     map[string]*pendingRPC
	subscribers map[*subscriber]struct{}
	// Session events are numbered per relay process; replay holds the latest ones for reconnecting readers.
	epoch       string
	lastN       uint64
	replay      []replayEntry
	replayBytes int
	stopCh      chan struct{}
	stopOnce    sync.Once
	now         func() time.Time
}

func New() *Relay {
	r := &Relay{
		HostTTL:     DefaultHostTTL,
		RPCTimeout:  DefaultRPCTimeout,
		PingEvery:   SSEPingInterval,
		hosts:       make(map[string]*hostState),
		bySession:   make(map[string]string),
		byMachine:   make(map[string]string),
		pending:     make(map[string]*pendingRPC),
		subscribers: make(map[*subscriber]struct{}),
		epoch:       newReqID()[:8],
		stopCh:      make(chan struct{}),
		now:         time.Now,
	}
	go r.reapLoop()
	return r
}

func (r *Relay) Close() {
	r.stopOnce.Do(func() { close(r.stopCh) })
}

func (r *Relay) reapLoop() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.stopCh:
			return
		case <-ticker.C:
			r.Sweep()
		}
	}
}

// Sweep removes hosts whose last poll/activity exceeded HostTTL and fails their pending RPCs.
func (r *Relay) Sweep() {
	r.mu.Lock()
	now := r.now()
	ttl := r.HostTTL
	if ttl <= 0 {
		ttl = DefaultHostTTL
	}
	sessionsChanged := false
	machinesChanged := false
	for hostID, h := range r.hosts {
		if h.polling > 0 || now.Sub(h.lastSeen) <= ttl {
			continue
		}
		sc, mc := r.removeHostLocked(hostID)
		sessionsChanged = sessionsChanged || sc
		machinesChanged = machinesChanged || mc
	}
	var sessionsSnap, machinesSnap []byte
	if sessionsChanged {
		sessionsSnap = r.sessionsEventLocked()
	}
	if machinesChanged {
		machinesSnap = r.machinesEventLocked()
	}
	r.mu.Unlock()
	if sessionsSnap != nil {
		r.broadcast(sseMessage{event: "sessions", data: sessionsSnap})
	}
	if machinesSnap != nil {
		r.broadcast(sseMessage{event: "machines", data: machinesSnap})
	}
}

func (r *Relay) removeHostLocked(hostID string) (sessionsChanged bool, machinesChanged bool) {
	h, ok := r.hosts[hostID]
	if !ok {
		return false, false
	}
	sessionsChanged = len(h.sessions) > 0
	for sid := range h.sessions {
		if r.bySession[sid] == hostID {
			delete(r.bySession, sid)
		}
	}
	if h.machine != nil {
		machinesChanged = true
		if r.byMachine[h.machine.Device] == hostID {
			delete(r.byMachine, h.machine.Device)
		}
	}
	delete(r.hosts, hostID)
	for reqID, p := range r.pending {
		if p.hostID == hostID {
			delete(r.pending, reqID)
			select {
			case p.reply <- hostReply{Status: http.StatusServiceUnavailable, Body: errJSON("host_offline", "remote host disconnected")}:
			default:
			}
		}
	}
	return sessionsChanged, machinesChanged
}

// ServeHTTP handles all /v1/remote/* routes with split credentials:
//   - If remoteToken is empty, every /v1/remote/* route fails closed with 404.
//   - /v1/remote/host/* requires syncToken (when non-empty).
//   - Controller routes (/v1/remote/sessions, /v1/remote/machines, /v1/remote/events, ...) require remoteToken.
func (r *Relay) ServeHTTP(w http.ResponseWriter, req *http.Request, syncToken, remoteToken string) {
	if remoteToken == "" {
		writeErr(w, http.StatusNotFound, "not_found", "remote control is not enabled")
		return
	}
	path := req.URL.Path
	if strings.HasPrefix(path, "/v1/remote/host/") {
		if syncToken != "" && !bearerMatch(req.Header.Get("Authorization"), syncToken) {
			writeErr(w, http.StatusUnauthorized, "unauthorized", "a valid sync token is required")
			return
		}
		r.serveHost(w, req)
		return
	}
	if !bearerMatch(req.Header.Get("Authorization"), remoteToken) {
		writeErr(w, http.StatusUnauthorized, "unauthorized", "a valid remote control token is required")
		return
	}
	r.serveController(w, req)
}

func (r *Relay) serveHost(w http.ResponseWriter, req *http.Request) {
	path := req.URL.Path
	switch {
	case path == "/v1/remote/host/register" && req.Method == http.MethodPost:
		r.handleHostRegister(w, req)
	case path == "/v1/remote/host/machine" && req.Method == http.MethodPost:
		r.handleHostMachineRegister(w, req)
	case path == "/v1/remote/host/machine" && req.Method == http.MethodDelete:
		r.handleHostMachineUnregister(w, req)
	case path == "/v1/remote/host/poll" && req.Method == http.MethodGet:
		r.handleHostPoll(w, req)
	case path == "/v1/remote/host/events" && req.Method == http.MethodPost:
		r.handleHostEvents(w, req)
	case path == "/v1/remote/host/reply" && req.Method == http.MethodPost:
		r.handleHostReply(w, req)
	case strings.HasPrefix(path, "/v1/remote/host/sessions/") && req.Method == http.MethodDelete:
		r.handleHostUnregister(w, req)
	default:
		writeErr(w, http.StatusNotFound, "not_found", "resource not found")
	}
}

func (r *Relay) serveController(w http.ResponseWriter, req *http.Request) {
	path := req.URL.Path
	switch {
	case path == "/v1/remote/sessions" && req.Method == http.MethodGet:
		r.handleListSessions(w)
	case path == "/v1/remote/machines" && req.Method == http.MethodGet:
		r.handleListMachines(w)
	case path == "/v1/remote/events" && req.Method == http.MethodGet:
		r.serveEvents(w, req)
	case strings.HasPrefix(path, "/v1/remote/sessions/"):
		r.handleControllerSession(w, req)
	case strings.HasPrefix(path, "/v1/remote/machines/"):
		r.handleControllerMachine(w, req)
	default:
		writeErr(w, http.StatusNotFound, "not_found", "resource not found")
	}
}

func (r *Relay) handleHostRegister(w http.ResponseWriter, req *http.Request) {
	body, ok := readBody(w, req, maxRegisterBytes)
	if !ok {
		return
	}
	var meta SessionMeta
	if err := json.Unmarshal(body, &meta); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_json", "invalid registration payload")
		return
	}
	meta.SessionID = strings.TrimSpace(meta.SessionID)
	meta.HostID = strings.TrimSpace(meta.HostID)
	meta.Device = strings.TrimSpace(meta.Device)
	meta.Project = strings.TrimSpace(meta.Project)
	if meta.SessionID == "" || meta.HostID == "" || meta.Device == "" {
		writeErr(w, http.StatusBadRequest, "invalid_registration", "sessionId, hostId, and device are required")
		return
	}
	meta.UpdatedAt = r.now().UTC()

	r.mu.Lock()
	if owner, exists := r.bySession[meta.SessionID]; exists && owner != meta.HostID {
		r.mu.Unlock()
		writeErr(w, http.StatusConflict, "session_conflict", "session is already owned by another live host")
		return
	}
	h := r.ensureHostLocked(meta.HostID)
	h.lastSeen = r.now()
	if prev, ok := h.sessions[meta.SessionID]; ok {
		meta.Epoch, meta.Seq = prev.Epoch, prev.Seq
	}
	h.sessions[meta.SessionID] = meta
	r.bySession[meta.SessionID] = meta.HostID
	snapshot := r.sessionsEventLocked()
	r.mu.Unlock()

	r.broadcast(sseMessage{event: "sessions", data: snapshot})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "session": meta})
}

func (r *Relay) handleHostMachineRegister(w http.ResponseWriter, req *http.Request) {
	body, ok := readBody(w, req, maxRegisterBytes)
	if !ok {
		return
	}
	var meta MachineMeta
	if err := json.Unmarshal(body, &meta); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_json", "invalid machine registration payload")
		return
	}
	meta.HostID = strings.TrimSpace(meta.HostID)
	meta.Device = strings.TrimSpace(meta.Device)
	if meta.HostID == "" || meta.Device == "" {
		writeErr(w, http.StatusBadRequest, "invalid_registration", "hostId and device are required")
		return
	}
	meta.UpdatedAt = r.now().UTC()

	r.mu.Lock()
	// Replacing a previous machine daemon for the same device lets a restarted pi-sync-host take over immediately.
	if prevHostID, exists := r.byMachine[meta.Device]; exists && prevHostID != meta.HostID {
		if prevHost, ok := r.hosts[prevHostID]; ok {
			prevHost.machine = nil
			if len(prevHost.sessions) == 0 && prevHost.polling == 0 {
				delete(r.hosts, prevHostID)
			}
		}
		for reqID, p := range r.pending {
			if p.hostID == prevHostID && p.machine {
				delete(r.pending, reqID)
				select {
				case p.reply <- hostReply{Status: http.StatusServiceUnavailable, Body: errJSON("host_offline", "machine host reconnected")}:
				default:
				}
			}
		}
	}
	h := r.ensureHostLocked(meta.HostID)
	h.lastSeen = r.now()
	if h.machine != nil && h.machine.Device != meta.Device && r.byMachine[h.machine.Device] == meta.HostID {
		delete(r.byMachine, h.machine.Device)
	}
	copied := meta
	h.machine = &copied
	r.byMachine[meta.Device] = meta.HostID
	snapshot := r.machinesEventLocked()
	r.mu.Unlock()

	r.broadcast(sseMessage{event: "machines", data: snapshot})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "machine": meta})
}

func (r *Relay) handleHostMachineUnregister(w http.ResponseWriter, req *http.Request) {
	hostID := strings.TrimSpace(req.URL.Query().Get("hostId"))
	if hostID == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request", "hostId is required")
		return
	}
	r.mu.Lock()
	var snapshot []byte
	if h, ok := r.hosts[hostID]; ok && h.machine != nil {
		device := h.machine.Device
		h.machine = nil
		if r.byMachine[device] == hostID {
			delete(r.byMachine, device)
		}
		if len(h.sessions) == 0 && h.polling == 0 {
			delete(r.hosts, hostID)
		}
		for reqID, p := range r.pending {
			if p.hostID == hostID && p.machine {
				delete(r.pending, reqID)
				select {
				case p.reply <- hostReply{Status: http.StatusServiceUnavailable, Body: errJSON("host_offline", "machine host disconnected")}:
				default:
				}
			}
		}
		snapshot = r.machinesEventLocked()
	}
	r.mu.Unlock()
	if snapshot != nil {
		r.broadcast(sseMessage{event: "machines", data: snapshot})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (r *Relay) handleHostUnregister(w http.ResponseWriter, req *http.Request) {
	sessionID := strings.TrimPrefix(req.URL.Path, "/v1/remote/host/sessions/")
	hostID := strings.TrimSpace(req.URL.Query().Get("hostId"))
	if sessionID == "" || hostID == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request", "sessionId and hostId are required")
		return
	}
	r.mu.Lock()
	var snapshot []byte
	if owner, ok := r.bySession[sessionID]; ok && owner == hostID {
		delete(r.bySession, sessionID)
		if h, exists := r.hosts[hostID]; exists {
			delete(h.sessions, sessionID)
			if len(h.sessions) == 0 && h.machine == nil && h.polling == 0 {
				delete(r.hosts, hostID)
			}
		}
		for reqID, p := range r.pending {
			if p.sessionID == sessionID {
				delete(r.pending, reqID)
				select {
				case p.reply <- hostReply{Status: http.StatusServiceUnavailable, Body: errJSON("host_offline", "remote session closed")}:
				default:
				}
			}
		}
		snapshot = r.sessionsEventLocked()
	}
	r.mu.Unlock()
	if snapshot != nil {
		r.broadcast(sseMessage{event: "sessions", data: snapshot})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (r *Relay) handleHostPoll(w http.ResponseWriter, req *http.Request) {
	hostID := strings.TrimSpace(req.URL.Query().Get("hostId"))
	if hostID == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request", "hostId is required")
		return
	}
	wait := DefaultPollWait
	if raw := req.URL.Query().Get("wait"); raw != "" {
		if secs, err := strconv.Atoi(raw); err == nil && secs > 0 {
			wait = time.Duration(secs) * time.Second
			if wait > MaxPollWait {
				wait = MaxPollWait
			}
		}
	}

	r.mu.Lock()
	h, ok := r.hosts[hostID]
	if !ok || (h.machine == nil && len(h.sessions) == 0) {
		if ok && h.polling == 0 {
			delete(r.hosts, hostID)
		}
		r.mu.Unlock()
		writeErr(w, http.StatusGone, "host_not_registered", "host is not registered; re-register before polling")
		return
	}
	h.lastSeen = r.now()
	if len(h.commands) > 0 {
		cmds := h.commands
		h.commands = nil
		r.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"commands": cmds})
		return
	}
	h.polling++
	notify := h.notify
	r.mu.Unlock()

	defer func() {
		r.mu.Lock()
		if cur, ok := r.hosts[hostID]; ok {
			cur.polling--
			cur.lastSeen = r.now()
		}
		r.mu.Unlock()
	}()

	timer := time.NewTimer(wait)
	defer timer.Stop()

	select {
	case <-notify:
	case <-timer.C:
	case <-req.Context().Done():
		return
	case <-r.stopCh:
	}

	r.mu.Lock()
	var cmds []Command
	if cur, ok := r.hosts[hostID]; ok && len(cur.commands) > 0 {
		cmds = cur.commands
		cur.commands = nil
	}
	r.mu.Unlock()
	if cmds == nil {
		cmds = []Command{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"commands": cmds})
}

func (r *Relay) handleHostEvents(w http.ResponseWriter, req *http.Request) {
	body, ok := readBody(w, req, maxEventsBytes)
	if !ok {
		return
	}
	var payload struct {
		HostID    string            `json:"hostId"`
		SessionID string            `json:"sessionId"`
		Epoch     string            `json:"epoch"`
		Events    []json.RawMessage `json:"events"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_json", "invalid events payload")
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	owner, exists := r.bySession[payload.SessionID]
	h := r.hosts[payload.HostID]
	if !exists || owner != payload.HostID || h == nil {
		writeErr(w, http.StatusNotFound, "session_not_registered", "session is not registered for this host")
		return
	}
	h.lastSeen = r.now()
	meta := h.sessions[payload.SessionID]

	msg := sseMessage{event: "session_event"}
	for _, evt := range payload.Events {
		// The host numbers its events; the number goes out beside the event so a reader can line it up with a transcript.
		var numbered struct {
			Seq uint64 `json:"seq"`
		}
		_ = json.Unmarshal(evt, &numbered)
		epoch := ""
		if numbered.Seq > 0 {
			epoch = payload.Epoch
			meta.Epoch, meta.Seq = epoch, numbered.Seq
		}
		envelope, err := json.Marshal(struct {
			SessionID string          `json:"sessionId"`
			Event     json.RawMessage `json:"event"`
			Epoch     string          `json:"epoch,omitempty"`
			Seq       uint64          `json:"seq,omitempty"`
		}{SessionID: payload.SessionID, Event: evt, Epoch: epoch, Seq: numbered.Seq})
		if err != nil {
			continue
		}
		msg.data = envelope
		r.publishLocked(msg)
	}
	h.sessions[payload.SessionID] = meta
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (r *Relay) handleHostReply(w http.ResponseWriter, req *http.Request) {
	body, ok := readBody(w, req, maxReplyBytes)
	if !ok {
		return
	}
	var reply hostReply
	if err := json.Unmarshal(body, &reply); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_json", "invalid reply payload")
		return
	}
	r.mu.Lock()
	p, exists := r.pending[reply.ReqID]
	if exists && p.hostID == reply.HostID {
		delete(r.pending, reply.ReqID)
	} else {
		p = nil
	}
	if h, ok := r.hosts[reply.HostID]; ok {
		h.lastSeen = r.now()
	}
	r.mu.Unlock()
	if p != nil {
		if reply.Status == 0 {
			reply.Status = http.StatusOK
		}
		select {
		case p.reply <- reply:
		default:
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (r *Relay) handleListSessions(w http.ResponseWriter) {
	r.mu.Lock()
	sessions := r.listSessionsLocked()
	r.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"sessions": sessions})
}

func (r *Relay) handleListMachines(w http.ResponseWriter) {
	r.mu.Lock()
	machines := r.listMachinesLocked()
	r.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"machines": machines})
}

// serveEvents streams sessions, machines, and live session events to a controller.
func (r *Relay) serveEvents(w http.ResponseWriter, req *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, "streaming_unsupported", "streaming is not supported")
		return
	}
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Time{})

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	after := req.Header.Get("Last-Event-ID")
	if q := req.URL.Query().Get("after"); q != "" {
		after = q
	}
	sub := &subscriber{ch: make(chan sseMessage, subscriberBufSize)}
	r.mu.Lock()
	// Taken under the lock that numbers events, so the replay and the live stream neither overlap nor leave a gap.
	missed, resumed := r.missedLocked(after)
	r.subscribers[sub] = struct{}{}
	initialSessions := r.sessionsEventLocked()
	initialMachines := r.machinesEventLocked()
	r.mu.Unlock()

	defer func() {
		r.mu.Lock()
		delete(r.subscribers, sub)
		r.mu.Unlock()
	}()

	if !resumed {
		_ = writeSSE(w, "resync", []byte(`{"reason":"events_unavailable"}`))
	}
	for _, msg := range missed {
		_ = writeSSEMessage(w, msg)
	}
	// After the replay, so the snapshot's per-session numbers never run ahead of the events before it.
	_ = writeSSE(w, "machines", initialMachines)
	_ = writeSSE(w, "sessions", initialSessions)
	flusher.Flush()

	pingEvery := r.PingEvery
	if pingEvery <= 0 {
		pingEvery = SSEPingInterval
	}
	ticker := time.NewTicker(pingEvery)
	defer ticker.Stop()

	for {
		select {
		case <-req.Context().Done():
			return
		case <-r.stopCh:
			return
		case <-ticker.C:
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case msg := <-sub.ch:
			if err := writeSSEMessage(w, msg); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (r *Relay) handleControllerSession(w http.ResponseWriter, req *http.Request) {
	rest := strings.TrimPrefix(req.URL.Path, "/v1/remote/sessions/")
	parts := strings.Split(rest, "/")
	if len(parts) < 2 || parts[0] == "" {
		writeErr(w, http.StatusNotFound, "not_found", "resource not found")
		return
	}
	sessionID := parts[0]
	action := parts[1]

	switch {
	case action == "transcript" && len(parts) == 2 && req.Method == http.MethodGet:
		r.dispatchSessionRPC(w, req.Context(), sessionID, "transcript", nil)
	case action == "message" && len(parts) == 2 && req.Method == http.MethodPost:
		body, ok := readBody(w, req, maxCommandBytes)
		if !ok {
			return
		}
		if !json.Valid(body) {
			writeErr(w, http.StatusBadRequest, "invalid_json", "request body must be valid JSON")
			return
		}
		r.dispatchSessionRPC(w, req.Context(), sessionID, "message", body)
	case action == "stop" && len(parts) == 2 && req.Method == http.MethodPost:
		r.dispatchSessionRPC(w, req.Context(), sessionID, "stop", nil)
	case action == "close" && len(parts) == 2 && req.Method == http.MethodPost:
		r.dispatchSessionRPC(w, req.Context(), sessionID, "close", nil)
	case action == "thinking" && len(parts) == 2 && req.Method == http.MethodPost:
		body, ok := readBody(w, req, maxRegisterBytes)
		if !ok {
			return
		}
		if !json.Valid(body) {
			writeErr(w, http.StatusBadRequest, "invalid_json", "request body must be valid JSON")
			return
		}
		r.dispatchSessionRPC(w, req.Context(), sessionID, "set_thinking", body)
	case action == "model" && len(parts) == 2 && req.Method == http.MethodPost:
		body, ok := readBody(w, req, maxRegisterBytes)
		if !ok {
			return
		}
		if !json.Valid(body) {
			writeErr(w, http.StatusBadRequest, "invalid_json", "request body must be valid JSON")
			return
		}
		r.dispatchSessionRPC(w, req.Context(), sessionID, "set_model", body)
	case action == "extension-ui" && len(parts) == 3 && parts[2] != "" && req.Method == http.MethodPost:
		body, ok := readBody(w, req, maxRegisterBytes)
		if !ok {
			return
		}
		if len(body) == 0 {
			body = []byte("{}")
		}
		if !json.Valid(body) {
			writeErr(w, http.StatusBadRequest, "invalid_json", "request body must be valid JSON")
			return
		}
		wrapped, _ := json.Marshal(struct {
			RequestID string          `json:"requestId"`
			Body      json.RawMessage `json:"body"`
		}{RequestID: parts[2], Body: body})
		r.dispatchSessionRPC(w, req.Context(), sessionID, "answer_question", wrapped)
	default:
		writeErr(w, http.StatusNotFound, "not_found", "resource not found")
	}
}

func (r *Relay) handleControllerMachine(w http.ResponseWriter, req *http.Request) {
	rest := strings.TrimPrefix(req.URL.Path, "/v1/remote/machines/")
	parts := strings.Split(rest, "/")
	if len(parts) < 2 || parts[0] == "" {
		writeErr(w, http.StatusNotFound, "not_found", "resource not found")
		return
	}
	device, err := url.PathUnescape(parts[0])
	if err != nil || strings.TrimSpace(device) == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request", "invalid machine device name")
		return
	}
	action := parts[1]

	switch {
	case action == "history" && len(parts) == 2 && req.Method == http.MethodGet:
		q := req.URL.Query()
		payload := map[string]any{}
		if p := strings.TrimSpace(q.Get("project")); p != "" {
			payload["project"] = p
		}
		if s := strings.TrimSpace(q.Get("q")); s != "" {
			payload["q"] = s
		}
		if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n > 0 {
				payload["limit"] = n
			}
		}
		raw, _ := json.Marshal(payload)
		r.dispatchMachineRPC(w, req.Context(), device, "machine_history", raw)

	case action == "history" && len(parts) == 4 && parts[2] != "" && parts[3] == "transcript" && req.Method == http.MethodGet:
		sessionID, err := url.PathUnescape(parts[2])
		if err != nil || strings.TrimSpace(sessionID) == "" {
			writeErr(w, http.StatusBadRequest, "invalid_request", "invalid session id")
			return
		}
		raw, _ := json.Marshal(map[string]string{"sessionId": sessionID})
		r.dispatchMachineRPC(w, req.Context(), device, "machine_transcript", raw)

	case action == "spawn" && len(parts) == 2 && req.Method == http.MethodPost:
		body, ok := readBody(w, req, maxCommandBytes)
		if !ok {
			return
		}
		if len(body) == 0 {
			body = []byte("{}")
		}
		if !json.Valid(body) {
			writeErr(w, http.StatusBadRequest, "invalid_json", "request body must be valid JSON")
			return
		}
		r.dispatchMachineRPC(w, req.Context(), device, "machine_spawn", body)

	case action == "resume" && len(parts) == 2 && req.Method == http.MethodPost:
		body, ok := readBody(w, req, maxRegisterBytes)
		if !ok {
			return
		}
		if !json.Valid(body) {
			writeErr(w, http.StatusBadRequest, "invalid_json", "request body must be valid JSON")
			return
		}
		r.dispatchMachineRPC(w, req.Context(), device, "machine_resume", body)

	default:
		writeErr(w, http.StatusNotFound, "not_found", "resource not found")
	}
}

func (r *Relay) dispatchSessionRPC(w http.ResponseWriter, ctx context.Context, sessionID, cmdType string, payload json.RawMessage) {
	reqID := newReqID()
	r.mu.Lock()
	hostID, ok := r.bySession[sessionID]
	if !ok {
		r.mu.Unlock()
		writeErr(w, http.StatusNotFound, "host_offline", "remote session is not connected")
		return
	}
	h, ok := r.hosts[hostID]
	if !ok {
		delete(r.bySession, sessionID)
		r.mu.Unlock()
		writeErr(w, http.StatusNotFound, "host_offline", "remote host is not connected")
		return
	}
	pending := &pendingRPC{
		hostID:    hostID,
		sessionID: sessionID,
		reply:     make(chan hostReply, 1),
	}
	r.pending[reqID] = pending
	h.commands = append(h.commands, Command{
		ReqID:     reqID,
		SessionID: sessionID,
		Type:      cmdType,
		Payload:   payload,
	})
	close(h.notify)
	h.notify = make(chan struct{})
	r.mu.Unlock()

	r.awaitRPC(w, ctx, reqID, pending)
}

func (r *Relay) dispatchMachineRPC(w http.ResponseWriter, ctx context.Context, device, cmdType string, payload json.RawMessage) {
	reqID := newReqID()
	r.mu.Lock()
	hostID, ok := r.byMachine[device]
	if !ok {
		r.mu.Unlock()
		writeErr(w, http.StatusNotFound, "machine_offline", "machine host is not connected")
		return
	}
	h, ok := r.hosts[hostID]
	if !ok || h.machine == nil {
		delete(r.byMachine, device)
		r.mu.Unlock()
		writeErr(w, http.StatusNotFound, "machine_offline", "machine host is not connected")
		return
	}
	pending := &pendingRPC{
		hostID:  hostID,
		machine: true,
		reply:   make(chan hostReply, 1),
	}
	r.pending[reqID] = pending
	h.commands = append(h.commands, Command{
		ReqID:   reqID,
		Type:    cmdType,
		Payload: payload,
	})
	close(h.notify)
	h.notify = make(chan struct{})
	r.mu.Unlock()

	r.awaitRPC(w, ctx, reqID, pending)
}

func (r *Relay) awaitRPC(w http.ResponseWriter, ctx context.Context, reqID string, pending *pendingRPC) {
	timeout := r.RPCTimeout
	if timeout <= 0 {
		timeout = DefaultRPCTimeout
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case rep := <-pending.reply:
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(rep.Status)
		if len(rep.Body) > 0 {
			_, _ = w.Write(rep.Body)
		} else {
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	case <-timer.C:
		r.mu.Lock()
		delete(r.pending, reqID)
		r.mu.Unlock()
		writeErr(w, http.StatusGatewayTimeout, "host_timeout", "remote host did not answer in time")
	case <-ctx.Done():
		r.mu.Lock()
		delete(r.pending, reqID)
		r.mu.Unlock()
	}
}

func (r *Relay) ensureHostLocked(hostID string) *hostState {
	h, ok := r.hosts[hostID]
	if !ok {
		h = &hostState{
			id:       hostID,
			lastSeen: r.now(),
			sessions: make(map[string]SessionMeta),
			notify:   make(chan struct{}),
		}
		r.hosts[hostID] = h
	}
	return h
}

func (r *Relay) listSessionsLocked() []SessionMeta {
	sessions := make([]SessionMeta, 0, len(r.bySession))
	for sid, hostID := range r.bySession {
		if h, ok := r.hosts[hostID]; ok {
			if meta, exists := h.sessions[sid]; exists {
				sessions = append(sessions, meta)
			}
		}
	}
	sort.Slice(sessions, func(i, j int) bool {
		if !sessions[i].UpdatedAt.Equal(sessions[j].UpdatedAt) {
			return sessions[i].UpdatedAt.After(sessions[j].UpdatedAt)
		}
		return sessions[i].SessionID < sessions[j].SessionID
	})
	return sessions
}

func (r *Relay) listMachinesLocked() []MachineMeta {
	machines := make([]MachineMeta, 0, len(r.byMachine))
	for _, hostID := range r.byMachine {
		if h, ok := r.hosts[hostID]; ok && h.machine != nil {
			machines = append(machines, *h.machine)
		}
	}
	sort.Slice(machines, func(i, j int) bool {
		return machines[i].Device < machines[j].Device
	})
	return machines
}

func (r *Relay) sessionsEventLocked() []byte {
	data, _ := json.Marshal(map[string]any{"sessions": r.listSessionsLocked()})
	return data
}

func (r *Relay) machinesEventLocked() []byte {
	data, _ := json.Marshal(map[string]any{"machines": r.listMachinesLocked()})
	return data
}

func (r *Relay) broadcast(msg sseMessage) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.fanoutLocked(msg)
}

// publishLocked numbers a session event, keeps it for replay, and sends it to every subscriber.
func (r *Relay) publishLocked(msg sseMessage) {
	r.lastN++
	msg.id = r.epoch + "-" + strconv.FormatUint(r.lastN, 10)
	r.replay = append(r.replay, replayEntry{n: r.lastN, msg: msg})
	r.replayBytes += len(msg.data)
	if len(r.replay) > replayMaxEvents || r.replayBytes > replayMaxBytes {
		// Down to three quarters at once, so the copy below happens once per thousand events, not on every one.
		drop := 0
		for len(r.replay)-drop > replayMaxEvents*3/4 || (r.replayBytes > replayMaxBytes*3/4 && len(r.replay)-drop > 1) {
			r.replayBytes -= len(r.replay[drop].msg.data)
			drop++
		}
		r.replay = append(r.replay[:0:0], r.replay[drop:]...)
	}
	r.fanoutLocked(msg)
}

// missedLocked returns the session events after the stream position `after` ("<relay epoch>-<n>").
// resumed is false when the reader asked to resume and the relay can no longer serve every event it missed (the
// relay restarted or already dropped them): the reader must reload its transcripts.
func (r *Relay) missedLocked(after string) (missed []sseMessage, resumed bool) {
	if after == "" {
		return nil, true
	}
	epoch, raw, ok := strings.Cut(after, "-")
	n, err := strconv.ParseUint(raw, 10, 64)
	if !ok || err != nil || epoch != r.epoch || n > r.lastN {
		return nil, false
	}
	if n == r.lastN {
		return nil, true
	}
	if len(r.replay) == 0 || r.replay[0].n > n+1 {
		return nil, false
	}
	for _, entry := range r.replay {
		if entry.n > n {
			missed = append(missed, entry.msg)
		}
	}
	return missed, true
}

func (r *Relay) fanoutLocked(msg sseMessage) {
	for sub := range r.subscribers {
		select {
		case sub.ch <- msg:
		default:
			// Drain and enqueue a resync signal so slow controllers reload instead of stalling hosts.
			for len(sub.ch) > 0 {
				<-sub.ch
			}
			select {
			case sub.ch <- sseMessage{event: "resync", data: []byte(`{"reason":"slow_reader"}`)}:
			default:
			}
		}
	}
}

func bearerMatch(header, token string) bool {
	return subtle.ConstantTimeCompare([]byte(header), []byte("Bearer "+token)) == 1
}

func newReqID() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func readBody(w http.ResponseWriter, req *http.Request, limit int64) ([]byte, bool) {
	defer req.Body.Close()
	body, err := io.ReadAll(io.LimitReader(req.Body, limit+1))
	if err != nil {
		writeErr(w, http.StatusBadRequest, "read_failed", "could not read request body")
		return nil, false
	}
	if int64(len(body)) > limit {
		writeErr(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds size limit")
		return nil, false
	}
	return body, true
}

func errJSON(code, message string) json.RawMessage {
	data, _ := json.Marshal(map[string]string{"error": code, "message": message})
	return data
}

func writeErr(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(errJSON(code, message))
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeSSEMessage(w io.Writer, msg sseMessage) error {
	if msg.id != "" {
		if _, err := io.WriteString(w, "id: "+msg.id+"\n"); err != nil {
			return err
		}
	}
	return writeSSE(w, msg.event, msg.data)
}

func writeSSE(w io.Writer, event string, data []byte) error {
	if _, err := io.WriteString(w, "event: "+event+"\ndata: "); err != nil {
		return err
	}
	if _, err := w.Write(data); err != nil {
		return err
	}
	_, err := io.WriteString(w, "\n\n")
	return err
}

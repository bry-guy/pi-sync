package lease

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"sync"
	"time"
)

const (
	DefaultHeartbeat = 20 * time.Second
	DefaultExpiry    = 120 * time.Second
)

var (
	ErrActive       = errors.New("session lease is active")
	ErrInvalidToken = errors.New("lease token is invalid or expired")
	ErrNotFound     = errors.New("lease not found")
)

type Clock interface {
	Now() time.Time
}

type RealClock struct{}

func (RealClock) Now() time.Time { return time.Now() }

type Lease struct {
	SessionID  string    `json:"sessionId"`
	Token      string    `json:"-"`
	Holder     string    `json:"holder"`
	AcquiredAt time.Time `json:"acquiredAt"`
	ExpiresAt  time.Time `json:"expiresAt"`
	// Turn marks a lease held for a running turn, as opposed to a brief upload between turns.
	Turn bool `json:"turn,omitempty"`
	// RequestedBy names a device that asked the holder to stop at its next step and hand the conversation over.
	RequestedBy string `json:"requestedBy,omitempty"`
	requestedAt time.Time
}

// requestTTL bounds a hand-over request: a requester waits less than this, then gives up or takes over, and a
// request it gave up on must not stop the holder's turn later.
const requestTTL = 2 * time.Minute

// asked drops a request older than requestTTL from a copy of the lease.
func asked(value Lease, now time.Time) Lease {
	if value.RequestedBy != "" && now.Sub(value.requestedAt) > requestTTL {
		value.RequestedBy = ""
	}
	return value
}

// Interruption is a turn whose lease expired instead of being released: the device running it went to sleep, lost
// its connection or crashed before the turn finished.
type Interruption struct {
	Device    string    `json:"device"`
	At        time.Time `json:"at"`
	StartedAt time.Time `json:"startedAt"`
}

// interruptionTTL bounds how long an interruption nobody picked up is remembered.
const interruptionTTL = 7 * 24 * time.Hour

type Options struct {
	// TakeOver replaces an active lease instead of failing with ErrActive.
	TakeOver bool
	// Turn marks the lease as a running turn, so its expiry is recorded as an interruption.
	Turn bool
}

type Registry struct {
	mu          sync.Mutex
	leases      map[string]Lease
	interrupted map[string]Interruption
	clock       Clock
	duration    time.Duration
}

func New(clock Clock, duration time.Duration) *Registry {
	if clock == nil {
		clock = RealClock{}
	}
	if duration <= 0 {
		duration = DefaultExpiry
	}
	return &Registry{leases: make(map[string]Lease), interrupted: make(map[string]Interruption), clock: clock, duration: duration}
}

func (r *Registry) Acquire(sessionID, holder string) (Lease, error) {
	return r.AcquireWith(sessionID, holder, Options{})
}

// TakeOver replaces any active lease, invalidating the previous holder's token.
func (r *Registry) TakeOver(sessionID, holder string) (Lease, error) {
	return r.AcquireWith(sessionID, holder, Options{TakeOver: true})
}

// AcquireWith takes the lease. Any device taking it picks the conversation up, so an interruption is forgotten.
func (r *Registry) AcquireWith(sessionID, holder string, options Options) (Lease, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.clock.Now()
	r.removeExpiredLocked(now)
	if current, ok := r.leases[sessionID]; ok && !options.TakeOver {
		return current, ErrActive
	}
	token, err := newToken()
	if err != nil {
		return Lease{}, err
	}
	lease := Lease{
		SessionID:  sessionID,
		Token:      token,
		Holder:     sanitizeHolder(holder),
		AcquiredAt: now,
		ExpiresAt:  now.Add(r.duration),
		Turn:       options.Turn,
	}
	r.leases[sessionID] = lease
	delete(r.interrupted, sessionID)
	return lease, nil
}

// Request asks the current holder to hand the conversation over; the holder learns it from its next renewal.
func (r *Registry) Request(sessionID, by string) (Lease, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.removeExpiredLocked(r.clock.Now())
	current, ok := r.leases[sessionID]
	if !ok {
		return Lease{}, ErrNotFound
	}
	current.RequestedBy = sanitizeHolder(by)
	current.requestedAt = r.clock.Now()
	r.leases[sessionID] = current
	return current, nil
}

// Interrupted reports a turn on this conversation that stopped without finishing and that nobody picked up since.
func (r *Registry) Interrupted(sessionID string) (Interruption, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.removeExpiredLocked(r.clock.Now())
	value, ok := r.interrupted[sessionID]
	return value, ok
}

func (r *Registry) Renew(sessionID, token string) (Lease, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.clock.Now()
	current, ok := r.leases[sessionID]
	if !ok || !sameToken(current.Token, token) || !now.Before(current.ExpiresAt) {
		if ok && !now.Before(current.ExpiresAt) {
			r.expireLocked(sessionID, current)
		}
		return Lease{}, ErrInvalidToken
	}
	current.ExpiresAt = now.Add(r.duration)
	r.leases[sessionID] = current
	return asked(current, now), nil
}

func (r *Registry) Release(sessionID, token string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.clock.Now()
	current, ok := r.leases[sessionID]
	if !ok {
		return ErrNotFound
	}
	if !now.Before(current.ExpiresAt) {
		r.expireLocked(sessionID, current)
		return ErrInvalidToken
	}
	if !sameToken(current.Token, token) {
		return ErrInvalidToken
	}
	delete(r.leases, sessionID)
	return nil
}

func (r *Registry) Current(sessionID string) (Lease, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.clock.Now()
	r.removeExpiredLocked(now)
	lease, ok := r.leases[sessionID]
	return asked(lease, now), ok
}

func (r *Registry) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.leases = make(map[string]Lease)
	r.interrupted = make(map[string]Interruption)
}

func (r *Registry) removeExpiredLocked(now time.Time) {
	for id, current := range r.leases {
		if !now.Before(current.ExpiresAt) {
			r.expireLocked(id, current)
		}
	}
	for id, value := range r.interrupted {
		if now.Sub(value.At) > interruptionTTL {
			delete(r.interrupted, id)
		}
	}
}

// expireLocked drops a lease that ran out. A turn's lease running out means the turn never finished.
func (r *Registry) expireLocked(sessionID string, current Lease) {
	delete(r.leases, sessionID)
	if current.Turn {
		r.interrupted[sessionID] = Interruption{Device: current.Holder, At: current.ExpiresAt, StartedAt: current.AcquiredAt}
	}
}

func newToken() (string, error) {
	bytes := make([]byte, 32)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(bytes), nil
}

func sameToken(left, right string) bool {
	// Tokens are random and never persisted in sessions. A direct comparison is
	// sufficient here; the API only exposes the token to the current client.
	return left != "" && right != "" && len(left) == len(right) && subtle.ConstantTimeCompare([]byte(left), []byte(right)) == 1
}

func sanitizeHolder(holder string) string {
	if len(holder) > 128 {
		holder = holder[:128]
	}
	for index, character := range holder {
		if character == '\r' || character == '\n' || character == 0 {
			return "client"
		}
		if index == 0 && character == 0 {
			return "client"
		}
	}
	if holder == "" {
		return "client"
	}
	return holder
}

func IsActive(err error) bool       { return errors.Is(err, ErrActive) }
func IsInvalidToken(err error) bool { return errors.Is(err, ErrInvalidToken) }
func IsNotFound(err error) bool     { return errors.Is(err, ErrNotFound) }

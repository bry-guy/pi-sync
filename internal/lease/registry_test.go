package lease

import (
	"testing"
	"time"
)

type fakeClock struct{ now time.Time }

func (c *fakeClock) Now() time.Time { return c.now }

func TestAcquireRenewExpiryAndRelease(t *testing.T) {
	clock := &fakeClock{now: time.Unix(100, 0)}
	registry := New(clock, 10*time.Second)
	first, err := registry.Acquire("session", "laptop")
	if err != nil {
		t.Fatalf("Acquire() error = %v", err)
	}
	if _, err := registry.Acquire("session", "other"); !IsActive(err) {
		t.Fatalf("second Acquire() error = %v, want active", err)
	}
	clock.now = clock.now.Add(5 * time.Second)
	renewed, err := registry.Renew("session", first.Token)
	if err != nil {
		t.Fatalf("Renew() error = %v", err)
	}
	if !renewed.ExpiresAt.Equal(time.Unix(115, 0)) {
		t.Fatalf("renewed expiry = %v", renewed.ExpiresAt)
	}
	clock.now = clock.now.Add(11 * time.Second)
	if _, ok := registry.Current("session"); ok {
		t.Fatal("expired lease remains current")
	}
	if err := registry.Release("session", first.Token); !IsNotFound(err) {
		t.Fatalf("Release() error = %v, want not found", err)
	}
}

func TestInvalidTokenDoesNotRelease(t *testing.T) {
	clock := &fakeClock{now: time.Unix(100, 0)}
	registry := New(clock, time.Minute)
	value, err := registry.Acquire("session", "client")
	if err != nil {
		t.Fatal(err)
	}
	if err := registry.Release("session", "wrong"); !IsInvalidToken(err) {
		t.Fatalf("Release() error = %v", err)
	}
	if _, ok := registry.Current(value.SessionID); !ok {
		t.Fatal("invalid release removed the lease")
	}
	registry.Reset()
	if _, ok := registry.Current(value.SessionID); ok {
		t.Fatal("Reset() retained lease")
	}
}

func TestTurnExpiryIsAnInterruption(t *testing.T) {
	clock := &fakeClock{now: time.Unix(100, 0)}
	registry := New(clock, 10*time.Second)
	if _, err := registry.AcquireWith("idle", "laptop", Options{}); err != nil {
		t.Fatal(err)
	}
	released, err := registry.AcquireWith("released", "laptop", Options{Turn: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := registry.Release("released", released.Token); err != nil {
		t.Fatal(err)
	}
	if _, err := registry.AcquireWith("turn", "laptop", Options{Turn: true}); err != nil {
		t.Fatal(err)
	}
	clock.now = clock.now.Add(11 * time.Second)
	got, ok := registry.Interrupted("turn")
	if !ok || got.Device != "laptop" || !got.At.Equal(time.Unix(110, 0)) || !got.StartedAt.Equal(time.Unix(100, 0)) {
		t.Fatalf("Interrupted(turn) = %+v, %v", got, ok)
	}
	for _, id := range []string{"idle", "released"} {
		if _, ok := registry.Interrupted(id); ok {
			t.Fatalf("%s: only an expired turn lease is an interruption", id)
		}
	}
	// Whoever takes the conversation next picks the turn up.
	if _, err := registry.AcquireWith("turn", "web", Options{Turn: true}); err != nil {
		t.Fatal(err)
	}
	if _, ok := registry.Interrupted("turn"); ok {
		t.Fatal("acquiring did not clear the interruption")
	}
}

func TestExpiryNoticedByRenewIsAnInterruption(t *testing.T) {
	clock := &fakeClock{now: time.Unix(100, 0)}
	registry := New(clock, 10*time.Second)
	held, err := registry.AcquireWith("turn", "laptop", Options{Turn: true})
	if err != nil {
		t.Fatal(err)
	}
	clock.now = clock.now.Add(30 * time.Second)
	if _, err := registry.Renew("turn", held.Token); !IsInvalidToken(err) {
		t.Fatalf("Renew() after expiry = %v", err)
	}
	if _, ok := registry.Interrupted("turn"); !ok {
		t.Fatal("a renewal that finds the lease expired must still record the interruption")
	}
	clock.now = clock.now.Add(interruptionTTL + time.Second)
	if _, ok := registry.Interrupted("turn"); ok {
		t.Fatal("an interruption nobody picked up is forgotten after its TTL")
	}
}

func TestRequestReachesTheHolder(t *testing.T) {
	clock := &fakeClock{now: time.Unix(100, 0)}
	registry := New(clock, 10*time.Second)
	if _, err := registry.Request("turn", "web"); !IsNotFound(err) {
		t.Fatalf("Request() without a lease = %v", err)
	}
	held, err := registry.AcquireWith("turn", "laptop", Options{Turn: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := registry.Request("turn", "web"); err != nil {
		t.Fatal(err)
	}
	renewed, err := registry.Renew("turn", held.Token)
	if err != nil || renewed.RequestedBy != "web" {
		t.Fatalf("Renew() = %+v, %v; want requestedBy web", renewed, err)
	}
	// A request the requester gave up on stops mattering.
	for i := 0; i < 25; i++ {
		clock.now = clock.now.Add(5 * time.Second)
		if _, err := registry.Renew("turn", held.Token); err != nil {
			t.Fatal(err)
		}
	}
	if renewed, _ := registry.Renew("turn", held.Token); renewed.RequestedBy != "" {
		t.Fatalf("a request older than %v is still reported: %+v", requestTTL, renewed)
	}
	if current, _ := registry.Current("turn"); current.RequestedBy != "" {
		t.Fatal("Current() reports a stale request")
	}
	if err := registry.Release("turn", held.Token); err != nil {
		t.Fatal(err)
	}
	next, err := registry.AcquireWith("turn", "web", Options{Turn: true})
	if err != nil || next.RequestedBy != "" {
		t.Fatalf("next lease = %+v, %v", next, err)
	}
}

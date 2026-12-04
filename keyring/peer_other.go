//go:build !linux

package main

import "net"

// SameUser relies on the owner-only socket folder outside Linux (macOS has no SO_PEERCRED; LOCAL_PEERCRED comes later).
func SameUser(net.Conn) error { return nil }

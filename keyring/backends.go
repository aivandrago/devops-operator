package main

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

// command runs a keychain tool without a shell, with a timeout, and returns stdout, stderr and the exit code.
func command(name string, args ...string) (string, string, int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	code := 0
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code, err = ee.ExitCode(), nil
	}
	return out.String(), errb.String(), code, err
}

// MacOS reads the login keychain with `security`. Each item's ACL should trust only this binary (SPEC §9.1.2).
type MacOS struct{}

func (MacOS) Name() string { return "macOS Keychain" }

func (MacOS) Get(service string) (string, error) {
	out, errs, code, err := command("security", "find-generic-password", "-s", service, "-w")
	if err != nil {
		return "", err
	}
	switch {
	case code == 0:
		return strings.TrimSuffix(out, "\n"), nil
	case code == 44:
		return "", ErrNotFound
	case strings.Contains(errs, "interaction is not allowed") || strings.Contains(errs, "locked"):
		return "", ErrLocked
	}
	return "", errors.New("security exited " + strings.TrimSpace(errs))
}

// SecretService reads the Linux Secret Service (GNOME Keyring, KWallet) with `secret-tool`.
type SecretService struct{}

func (SecretService) Name() string { return "Secret Service" }

func (SecretService) Get(service string) (string, error) {
	out, errs, code, err := command("secret-tool", "lookup", "service", service)
	if err != nil {
		return "", err
	}
	switch {
	case code == 0 && out != "":
		return strings.TrimSuffix(out, "\n"), nil
	case strings.Contains(strings.ToLower(errs), "locked") || strings.Contains(errs, "Cannot autolaunch"):
		return "", ErrLocked
	case code == 1 || out == "":
		return "", ErrNotFound
	}
	return "", errors.New("secret-tool exited " + strings.TrimSpace(errs))
}

// DefaultBackend picks the keychain of this OS.
func DefaultBackend() (Backend, error) {
	switch runtime.GOOS {
	case "darwin":
		return MacOS{}, nil
	case "linux":
		return SecretService{}, nil
	}
	return nil, errors.New("no keychain backend for " + runtime.GOOS + " yet")
}

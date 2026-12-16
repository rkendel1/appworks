package api

import (
	"context"
	"crypto/tls"
)

// Probe opens a TLS connection: a network effect through crypto/tls, not net or net/http.
func (s *Service) Probe(ctx context.Context, addr string) error {
	conn, err := tls.Dial("tcp", addr, nil)
	if err != nil {
		return err
	}
	return conn.Close()
}

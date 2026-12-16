package api

import (
	"context"
	"errors"
	"net/http"
	"os"
	"sync"

	"example.com/app/auth"
	"example.com/app/hook"
	"example.com/app/store"
)

type DeleteItemRequest struct{ ID int32 }
type CreateItemRequest struct{ Title string }

type Service struct{ Store *store.Store }

func (s *Service) currentUser(ctx context.Context) (*store.User, error) {
	id := auth.GetUserID(ctx)
	if id == 0 {
		return nil, nil
	}
	return s.Store.GetUser(ctx, &store.FindUser{ID: &id})
}

func (s *Service) requireUser(ctx context.Context) (*store.User, error) {
	u, err := s.currentUser(ctx)
	if err != nil {
		return nil, err
	}
	if u == nil {
		return nil, errors.New("unauthenticated")
	}
	return u, nil
}

func (s *Service) DeleteItem(ctx context.Context, req *DeleteItemRequest) error {
	user, err := s.requireUser(ctx)
	if err != nil {
		return err
	}
	return s.Store.DeleteItem(ctx, &store.DeleteItem{ID: req.ID, ActorID: user.ID})
}

func (s *Service) CreateItem(ctx context.Context, req *CreateItemRequest) error {
	user, err := s.requireUser(ctx)
	if err != nil {
		return err
	}
	item := s.prepare(user, req)
	if err := s.Store.CreateItem(ctx, item); err != nil {
		return err
	}
	hook.PostAsync(&hook.Request{URL: "https://example.invalid", Body: item.Title})
	go s.audit(user.ID)
	return nil
}

func (s *Service) prepare(user *store.User, req *CreateItemRequest) *store.Item {
	return &store.Item{CreatorID: user.ID, Title: req.Title}
}

func (s *Service) audit(id int32) {}

// forEach runs a callback per path; each caller passes its own closure.
func (s *Service) forEach(paths []string, apply func(string) error) {
	for _, p := range paths {
		_ = apply(p)
	}
}

func (s *Service) PurgeFiles(ctx context.Context, paths []string) {
	s.forEach(paths, func(p string) error { return os.Remove(p) })
}

func (s *Service) AnnounceFiles(ctx context.Context, paths []string) {
	s.forEach(paths, func(p string) error {
		_, err := http.Get("https://example.invalid/" + p)
		return err
	})
}

func (s *Service) PurgeMine(ctx context.Context) error {
	user, err := s.requireUser(ctx)
	if err != nil {
		return err
	}
	if _, err := defaultEngine(); err != nil {
		return err
	}
	return s.Store.PurgeOwned(ctx, user.ID)
}

// RemoveMine always sets Owner: the unscoped delete cannot run on this path.
func (s *Service) RemoveMine(ctx context.Context) error {
	user, err := s.requireUser(ctx)
	if err != nil {
		return err
	}
	return s.Store.RemoveItems(ctx, &store.RemoveItems{Owner: &user.ID})
}

// RemoveAll leaves Owner unset: the analysis does not decide the branch and reports both deletes.
func (s *Service) RemoveAll(ctx context.Context) error {
	return s.Store.RemoveItems(ctx, &store.RemoveItems{})
}

// A process-wide value built once: its error is set inside the sync.Once closure, not on any request's call string, and
// is nil until (unless) building fails. A check of it decides nothing.
var (
	engineOnce sync.Once
	engine     *string
	engineErr  error
)

func defaultEngine() (*string, error) {
	engineOnce.Do(func() {
		engine, engineErr = buildEngine()
	})
	return engine, engineErr
}

func buildEngine() (*string, error) {
	if os.Getenv("ENGINE_OFF") != "" {
		return nil, errors.New("engine off")
	}
	v := "engine"
	return &v, nil
}

func (s *Service) DetachItem(ctx context.Context, req *DeleteItemRequest) error {
	if _, err := s.requireUser(ctx); err != nil {
		return err
	}
	return s.Store.Detach(ctx, req.ID)
}

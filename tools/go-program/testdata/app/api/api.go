package api

import (
	"context"
	"errors"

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

package store

import (
	"context"
	"errors"
	"sync"
)

var ErrDenied = errors.New("denied")

type User struct {
	ID   int32
	Name string
}

type FindUser struct {
	ID *int32
}

type Item struct {
	ID        int32
	CreatorID int32
	Title     string
	Parent    *int32
}

type DeleteItem struct {
	ID      int32
	ActorID int32
}

type Driver interface {
	ListUsers(ctx context.Context, find *FindUser) ([]*User, error)
	DeleteItem(ctx context.Context, d *DeleteItem) error
	CreateItem(ctx context.Context, item *Item) error
	PurgeOwned(ctx context.Context, ownerID int32) error
	RemoveItems(ctx context.Context, r *RemoveItems) error
	Detach(ctx context.Context, id int32) error
	Archive(ctx context.Context, id int32) error
}

type Store struct {
	driver Driver
	cache  sync.Map
}

func New(d Driver) *Store { return &Store{driver: d} }

func (s *Store) GetUser(ctx context.Context, find *FindUser) (*User, error) {
	if find.ID != nil {
		if v, ok := s.cache.Load(*find.ID); ok {
			if u, ok := v.(*User); ok {
				return u, nil
			}
		}
	}
	list, err := s.driver.ListUsers(ctx, find)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, nil
	}
	return list[0], nil
}

func (s *Store) DeleteItem(ctx context.Context, d *DeleteItem) error {
	if d.ActorID <= 0 {
		return ErrDenied
	}
	return s.driver.DeleteItem(ctx, d)
}

func (s *Store) CreateItem(ctx context.Context, item *Item) error {
	return s.driver.CreateItem(ctx, item)
}

func (s *Store) PurgeOwned(ctx context.Context, ownerID int32) error {
	return s.driver.PurgeOwned(ctx, ownerID)
}

// RemoveItems removes the owner's items when Owner is set, and every item otherwise.
type RemoveItems struct{ Owner *int32 }

func (s *Store) RemoveItems(ctx context.Context, r *RemoveItems) error {
	return s.driver.RemoveItems(ctx, r)
}

func (s *Store) Detach(ctx context.Context, id int32) error {
	return s.driver.Detach(ctx, id)
}

func (s *Store) Archive(ctx context.Context, id int32) error { return s.driver.Archive(ctx, id) }

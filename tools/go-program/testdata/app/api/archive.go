package api

import "context"

func (s *Service) ArchiveItem(ctx context.Context, id int32) error {
	return s.Store.Archive(ctx, id)
}

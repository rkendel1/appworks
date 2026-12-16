package auth

import "context"

type ContextKey int

const (
	UserIDContextKey ContextKey = iota
	TokenContextKey
)

func SetUser(ctx context.Context, id int32) context.Context {
	return context.WithValue(ctx, UserIDContextKey, id)
}

func GetUserID(ctx context.Context) int32 {
	if v, ok := ctx.Value(UserIDContextKey).(int32); ok {
		return v
	}
	return 0
}

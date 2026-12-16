package main

import (
	"database/sql"

	"example.com/app/api"
	"example.com/app/store"
	"example.com/app/store/sqlite"
)

func main() {
	db, _ := sql.Open("sqlite", "file::memory:")
	svc := &api.Service{Store: store.New(sqlite.New(db))}
	_ = svc
}

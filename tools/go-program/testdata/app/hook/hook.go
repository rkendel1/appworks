package hook

import (
	"log"
	"net/http"
	"strings"
)

type Request struct{ URL, Body string }

var queue = make(chan *Request, 8)

func init() {
	go func() {
		for r := range queue {
			if _, err := http.Post(r.URL, "application/json", strings.NewReader(r.Body)); err != nil {
				log.Print(err)
			}
		}
	}()
}

func PostAsync(r *Request) {
	select {
	case queue <- r:
	default:
		log.Print("dropped")
	}
}

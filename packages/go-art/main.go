package main

import (
	"encoding/json"
	"log"
	"net/http"
	"time"

	"github.com/gorilla/websocket"
)

var upgrader = websocket.Upgrader{}

func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		connection, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			log.Print("upgrade failed", err)
			return
		}
		defer connection.Close()
		connection.SetReadLimit(1 << 20)
		for {
			if err := connection.SetReadDeadline(time.Now().Add(5 * time.Minute)); err != nil {
				return
			}
			_, message, err := connection.ReadMessage()
			if err != nil {
				break
			}
			var input map[string]interface{}
			if err := json.Unmarshal(message, &input); err != nil || input == nil {
				return
			}
			log.Printf("received object with %d fields", len(input))
		}
	})

	server := &http.Server{Addr: ":6060", ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(server.ListenAndServe())
}

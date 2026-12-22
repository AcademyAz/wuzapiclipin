package main

import (
	"reflect"
	"testing"

	"go.mau.fi/whatsmeow"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
)

// SendList adds its own <biz><list type="product_list"/></biz> node. If
// whatsmeow also adds one for the wrapped list, the stanza carries two biz
// nodes and WhatsApp rejects it. Guards whatsmeow upgrades (d3594f7 broke it).
func TestWhatsmeowDoesNotDuplicateListBizNode(t *testing.T) {
	msg := &waE2E.Message{DocumentWithCaptionMessage: &waE2E.FutureProofMessage{
		Message: &waE2E.Message{ListMessage: &waE2E.ListMessage{
			Description: proto.String("menu"),
			ListType:    waE2E.ListMessage_SINGLE_SELECT.Enum(),
		}},
	}}
	build := reflect.ValueOf((&whatsmeow.Client{}).DangerousInternals()).MethodByName("GetMessageContent")
	out := build.Call([]reflect.Value{
		reflect.ValueOf(waBinary.Node{Tag: "participants"}),
		reflect.ValueOf(msg),
		reflect.ValueOf(waBinary.Attrs{"type": "text"}),
		reflect.ValueOf(false),
		reflect.Zero(build.Type().In(4)),
	})
	for _, node := range out[0].Interface().([]waBinary.Node) {
		if node.Tag == "biz" {
			t.Fatalf("whatsmeow added its own biz node: %v", node)
		}
	}
}

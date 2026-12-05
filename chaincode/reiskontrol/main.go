// Chaincode «reiskontrol» для Hyperledger Fabric 2.5 (fabric-contract-api-go).
// Запуск как Chaincode-as-a-Service (CCaaS) или обычный lifecycle — см. docs/FABRIC.md.
package main

import (
	"log"
	"os"

	"github.com/hyperledger/fabric-chaincode-go/shim"
	"github.com/hyperledger/fabric-contract-api-go/contractapi"
)

func main() {
	cc, err := contractapi.NewChaincode(&ReisKontrolContract{})
	if err != nil {
		log.Fatalf("создание chaincode: %v", err)
	}
	cc.Info.Title = "reiskontrol"
	cc.Info.Version = "1.0.0"

	// CCaaS: если задан CHAINCODE_SERVER_ADDRESS — chaincode сам слушает gRPC (удобно в docker-compose/k8s).
	if addr := os.Getenv("CHAINCODE_SERVER_ADDRESS"); addr != "" {
		server := &shim.ChaincodeServer{
			CCID:     os.Getenv("CHAINCODE_ID"),
			Address:  addr,
			CC:       cc,
			TLSProps: shim.TLSProperties{Disabled: os.Getenv("CHAINCODE_TLS_DISABLED") == "true"},
		}
		if err := server.Start(); err != nil {
			log.Fatalf("CCaaS: %v", err)
		}
		return
	}
	if err := cc.Start(); err != nil {
		log.Fatalf("запуск chaincode: %v", err)
	}
}

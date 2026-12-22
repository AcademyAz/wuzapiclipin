package main

import (
	"testing"

	"github.com/jmoiron/sqlx"
)

// Production ran fork migration 100 before the upstream migrations 16-18
// existed. Upgrading must still apply them and keep existing rows.
func TestUpstreamMigrationsApplyAfterForkMigration(t *testing.T) {
	historyDrivers(t, func(t *testing.T, db *sqlx.DB) {
		if err := initializeSchema(db); err != nil {
			t.Fatal(err)
		}
		for _, stmt := range []string{
			"DROP INDEX " + forkTestTokenIndex(t, db),
			"ALTER TABLE message_history DROP COLUMN sent_at",
			"DELETE FROM migrations WHERE id IN (16, 17, 18)",
			"INSERT INTO users (id,name,token,skip_groups) VALUES ('legacy','Legacy','legacy-token',TRUE)",
			"INSERT INTO message_history (user_id,chat_jid,sender_jid,message_id,timestamp,message_type) VALUES ('legacy','c','s','m',CURRENT_TIMESTAMP,'text')",
		} {
			if _, err := db.Exec(stmt); err != nil {
				t.Fatalf("%s: %v", stmt, err)
			}
		}

		if err := initializeSchema(db); err != nil {
			t.Fatalf("upgrade: %v", err)
		}

		var applied, rows int
		if err := db.Get(&applied, "SELECT COUNT(*) FROM migrations WHERE id IN (16, 17, 18, 100)"); err != nil || applied != 4 {
			t.Fatalf("applied migrations = %d, err = %v", applied, err)
		}
		if err := db.Get(&rows, "SELECT COUNT(*) FROM message_history WHERE message_id = 'm' AND sent_at IS NULL"); err != nil || rows != 1 {
			t.Fatalf("legacy history rows = %d, err = %v", rows, err)
		}
		if !skipGroupsEnabled(db, "legacy") {
			t.Fatal("skip_groups was lost in the upgrade")
		}
		if _, err := db.Exec("INSERT INTO users (id,name,token) VALUES ('dup','Dup','legacy-token')"); err == nil {
			t.Fatal("duplicate token was accepted")
		}
	})
}

func forkTestTokenIndex(t *testing.T, db *sqlx.DB) string {
	t.Helper()
	query := "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='users' AND sql LIKE '%(token)%'"
	if db.DriverName() != "sqlite" {
		query = "SELECT indexname FROM pg_indexes WHERE schemaname=current_schema() AND tablename='users' AND indexdef LIKE '%(token)%'"
	}
	var name string
	if err := db.Get(&name, query); err != nil {
		t.Fatal(err)
	}
	return name
}

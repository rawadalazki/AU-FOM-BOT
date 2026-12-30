// Both the sender (including inline callbacks) and shared chat state must be serial.
const keys = {
  sender: p => `COALESCE(${p}payload #>> '{message,from,id}', ${p}payload #>> '{callback_query,from,id}', ${p}payload #>> '{my_chat_member,from,id}')`,
  chat: p => `COALESCE(${p}payload #>> '{message,chat,id}', ${p}payload #>> '{callback_query,message,chat,id}', ${p}payload #>> '{my_chat_member,chat,id}')`
};

const indexes = Object.entries(keys).flatMap(([name, key]) => [
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS inbox_v2_${name}_pending
     ON telegram_inbox (faculty_id, (${key('')}), update_id) WHERE payload IS NOT NULL`,
  // Protect against a late, lower update_id arriving between two replicas' snapshots.
  `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS inbox_v2_${name}_running
     ON telegram_inbox (faculty_id, (${key('')})) WHERE lease_id IS NOT NULL`
]);

const ready = Object.values(keys).map(key => `
  NOT EXISTS (
    SELECT 1 FROM telegram_inbox prev
    WHERE prev.faculty_id = j.faculty_id AND prev.payload IS NOT NULL
      AND ${key('prev.')} = ${key('j.')}
      AND prev.update_id <> j.update_id
      AND (prev.lease_id IS NOT NULL OR (j.lease_id IS NULL AND prev.update_id < j.update_id))
  )`).join(' AND ');

// The claim is a single transaction. No session locks or pinned connections during Telegram I/O.
const claim = `
  WITH candidates AS (
    SELECT j.faculty_id, j.update_id FROM telegram_inbox j
    WHERE j.payload IS NOT NULL AND j.available_at <= now()
      AND (j.attempts < 10 OR j.lease_id IS NOT NULL)
      AND ${ready}
    ORDER BY j.available_at, j.update_id
    LIMIT $1 FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE telegram_inbox t
  SET lease_id=gen_random_uuid(), available_at=now()+interval '5 minutes',
      attempts=LEAST(t.attempts+1,10)
  FROM candidates c WHERE t.faculty_id=c.faculty_id AND t.update_id=c.update_id
  RETURNING t.*`;

module.exports = { claim, indexes };

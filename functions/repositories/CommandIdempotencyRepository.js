const RECEIPT_COMMAND_TYPE = 'purchase_receipt_record';
const RECEIPT_REVERSAL_COMMAND_TYPE = 'purchase_receipt_reversal';
const SHORTAGE_CLOSURE_COMMAND_TYPE = 'purchase_shortage_closure';

// in_flight 记录的 stale 窗口：持有进程在 reserve 之后、finalize 之前崩溃时，
// 记录会永久停留 in_flight 并阻塞同键重试。超过该窗口的孤儿记录可被
// 后续同键请求原子接管（与 order-procurement-resource-locks 的自愈语义一致）。
export const DEFAULT_COMMAND_STALE_MS = 10 * 60 * 1000;

export class CommandIdempotencyRepository {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
    this.uuid = deps.uuid || (() => crypto.randomUUID());
    this.staleMs = Number.isFinite(deps.staleMs) ? deps.staleMs : DEFAULT_COMMAND_STALE_MS;
  }

  async reserveReceiptCommand(scopeKey, idempotencyKey, requestFingerprint) {
    return this.reserveCommand(RECEIPT_COMMAND_TYPE, scopeKey, idempotencyKey, requestFingerprint);
  }

  async reserveReversalCommand(scopeKey, idempotencyKey, requestFingerprint) {
    return this.reserveCommand(
      RECEIPT_REVERSAL_COMMAND_TYPE,
      scopeKey,
      idempotencyKey,
      requestFingerprint
    );
  }

  async reserveShortageClosureCommand(scopeKey, idempotencyKey, requestFingerprint) {
    return this.reserveCommand(
      SHORTAGE_CLOSURE_COMMAND_TYPE,
      scopeKey,
      idempotencyKey,
      requestFingerprint
    );
  }

  buildInsertStatement(record) {
    return this.db
      .prepare(
        `INSERT OR IGNORE INTO command_idempotency (
          id,
          command_type,
          scope_key,
          idempotency_key,
          command_id,
          request_fingerprint,
          response_json,
          status,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        record.id,
        record.command_type,
        record.scope_key,
        record.idempotency_key,
        record.command_id,
        record.request_fingerprint ?? '',
        record.response_json ?? null,
        record.status,
        record.created_at,
        record.updated_at
      );
  }

  async reserveCommand(commandType, scopeKey, idempotencyKey, requestFingerprint) {
    const timestamp = this.now();
    const record = {
      id: this.uuid(),
      command_type: commandType,
      scope_key: scopeKey,
      idempotency_key: idempotencyKey,
      command_id: this.uuid(),
      request_fingerprint: requestFingerprint,
      response_json: null,
      status: 'in_flight',
      created_at: timestamp,
      updated_at: timestamp,
    };

    const insertResult = await this.buildInsertStatement(record).run();
    const persisted = await this.db
      .prepare(
        `SELECT * FROM command_idempotency
         WHERE command_type = ? AND scope_key = ? AND idempotency_key = ?`
      )
      .bind(commandType, scopeKey, idempotencyKey)
      .first();
    const ownsReservation = Number(insertResult?.meta?.changes || 0) === 1;

    if (!ownsReservation) {
      // in_flight 孤儿记录自愈：持有进程崩溃后记录永远停在 in_flight，
      // 同键重试会被"仍在处理中"永久阻塞。超过 stale 窗口且请求指纹一致的记录
      // 通过单条原子 UPDATE 接管，接管成功则由调用方重新执行命令
      const takenOver = await this.takeOverStaleInFlightCommand({
        commandType,
        scopeKey,
        idempotencyKey,
        record,
        persisted,
      });
      if (takenOver) return takenOver;

      // 若触发过接管竞争且未胜出，重读最新记录避免返回接管前的陈旧快照
      const refreshed = await this.db
        .prepare(
          `SELECT * FROM command_idempotency
           WHERE command_type = ? AND scope_key = ? AND idempotency_key = ?`
        )
        .bind(commandType, scopeKey, idempotencyKey)
        .first();
      return {
        existing: true,
        record: refreshed || persisted || record,
        insertStatement: null,
        ownsReservation: false,
      };
    }

    return {
      existing: false,
      record: persisted || record,
      insertStatement: null,
      ownsReservation: true,
    };
  }

  /**
   * 构建单条原子接管超时 in_flight 命令记录的 UPDATE 语句（强校验 request_fingerprint 一致，
   * 杜绝不同载荷复用超时幂等键绕过指纹校验，且避免 DELETE+INSERT 非原子窗口）。
   */
  buildTakeOverStaleInFlightStatement({
    commandType,
    scopeKey,
    idempotencyKey,
    staleBefore,
    requestFingerprint,
    nextCommandId,
    timestamp,
  }) {
    return this.db
      .prepare(
        `UPDATE command_idempotency
         SET command_id = ?,
             response_json = NULL,
             status = 'in_flight',
             updated_at = ?
         WHERE command_type = ?
           AND scope_key = ?
           AND idempotency_key = ?
           AND status = 'in_flight'
           AND updated_at < ?
           AND request_fingerprint = ?`
      )
      .bind(
        nextCommandId,
        timestamp,
        commandType,
        scopeKey,
        idempotencyKey,
        staleBefore,
        requestFingerprint
      );
  }

  /**
   * 尝试接管超过 stale 窗口且指纹匹配的 in_flight 记录。
   * 单条带 `AND status = 'in_flight' AND updated_at < ? AND request_fingerprint = ?`
   * 条件的原子 UPDATE 由 changes() = 1 仲裁唯一胜出者，彻底消除 DELETE+INSERT 竞态。
   * @returns {Promise<Object|null>} 接管成功返回新的预留结果，否则 null
   */
  async takeOverStaleInFlightCommand({
    commandType,
    scopeKey,
    idempotencyKey,
    record,
    persisted,
  }) {
    const staleBefore = this.now() - this.staleMs;
    if (
      !persisted ||
      persisted.status !== 'in_flight' ||
      Number(persisted.updated_at || 0) >= staleBefore ||
      persisted.request_fingerprint !== record.request_fingerprint
    ) {
      return null;
    }

    const takeoverResult = await this.buildTakeOverStaleInFlightStatement({
      commandType,
      scopeKey,
      idempotencyKey,
      staleBefore,
      requestFingerprint: record.request_fingerprint,
      nextCommandId: record.command_id,
      timestamp: record.updated_at,
    }).run();
    if (Number(takeoverResult?.meta?.changes || 0) !== 1) return null;

    console.warn(
      `[CommandIdempotency] Took over stale in_flight command (type=${commandType}, key=${idempotencyKey}, staleBefore=${staleBefore})`
    );
    return {
      existing: false,
      record: {
        ...record,
        id: persisted.id || record.id,
        created_at: persisted.created_at ?? record.created_at,
      },
      insertStatement: null,
      ownsReservation: true,
    };
  }

  /**
   * 仅删除仍处于 in_flight 的命令预留记录（绝不删除 committed 终态记录）。
   */
  buildAbortInFlightCommandStatement(commandId) {
    return this.db
      .prepare("DELETE FROM command_idempotency WHERE command_id = ? AND status = 'in_flight'")
      .bind(commandId);
  }

  /**
   * 仅释放资源锁（idempotency_key = '__resource_lock__' 且仍处于 in_flight）。
   */
  buildReleaseResourceLockStatement(commandId) {
    return this.db
      .prepare(
        "DELETE FROM command_idempotency WHERE command_id = ? AND idempotency_key = '__resource_lock__' AND status = 'in_flight'"
      )
      .bind(commandId);
  }

  /**
   * 安全代理至 buildAbortInFlightCommandStatement（防止误删 committed 记录）。
   */
  buildDeleteStatement(commandId) {
    return this.buildAbortInFlightCommandStatement(commandId);
  }

  /**
   * 构建删除过期 in_flight 记录的语句（stale steal）。
   *
   * 仅删除仍处于 in_flight 且 updated_at 早于 staleBefore 的记录：
   * 资源锁在持有进程崩溃后无人释放（正常完成的锁与业务写入同批次删除），
   * 命令幂等预留同理（Worker 在 reserve 与 finalize 之间被杀），
   * 若无自愈机制会永久阻塞该资源/命令的后续请求。由调用方传入时间下限。
   */
  buildStealStaleLockStatement({ commandType, scopeKey, idempotencyKey, staleBefore }) {
    return this.db
      .prepare(
        `DELETE FROM command_idempotency
         WHERE command_type = ?
           AND scope_key = ?
           AND idempotency_key = ?
           AND status = 'in_flight'
           AND updated_at < ?`
      )
      .bind(commandType, scopeKey, idempotencyKey, staleBefore);
  }

  /**
   * 原子抢占 failed 记录的续跑权（failed → in_flight），防止并发重试重复 resume，
   * 并让后续 buildFinalizeStatement（WHERE status = 'in_flight'）能够正确收敛为 committed。
   * @returns {Promise<boolean>} 抢占成功返回 true
   */
  async claimFailedCommandForResume(commandId) {
    if (!commandId) return false;
    const timestamp = this.now();
    const result = await this.db
      .prepare(
        `UPDATE command_idempotency
         SET status = 'in_flight',
             updated_at = ?
         WHERE command_id = ?
           AND status = 'failed'`
      )
      .bind(timestamp, commandId)
      .run();
    return Number(result?.meta?.changes || 0) === 1;
  }

  async findByCommandId(commandId) {
    if (!commandId) return null;
    return this.db
      .prepare('SELECT * FROM command_idempotency WHERE command_id = ?')
      .bind(commandId)
      .first();
  }

  /**
   * 构建命令终结语句（B15 守卫：默认仅 in_flight 可终结，allowFromFailed 时允许 in_flight/failed）。
   */
  buildFinalizeStatement(commandId, responseJson, status = 'committed', options = {}) {
    const timestamp = this.now();
    const statusPredicate = options?.allowFromFailed
      ? "status IN ('in_flight', 'failed')"
      : "status = 'in_flight'";

    return this.db
      .prepare(
        `UPDATE command_idempotency
         SET response_json = ?,
             status = ?,
             updated_at = ?
         WHERE command_id = ?
           AND ${statusPredicate}`
      )
      .bind(
        responseJson == null ? null : JSON.stringify(responseJson),
        status,
        timestamp,
        commandId
      );
  }
}

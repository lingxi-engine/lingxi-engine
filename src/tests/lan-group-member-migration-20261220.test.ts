/**
 * 老库升级验证：lan_group_members 唯一键 (group_id,user_id) → (group_id,instance_id,user_id)。
 * 造一个「旧结构 + 有数据」的库，跑 initDB 的迁移，确认：
 *   1. 老数据不丢（补上新 id 规则）；
 *   2. 迁移后两台机器的 10001 能共存；
 *   3. 迁移幂等（再跑一次不炸）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';

import { initDB, closeDB, getDB, getLanGroupMembers, addLanGroupMember, migrateLanGroupMembersInstanceKey } from '../storage/db.js';

let tmpDir: string;

afterEach(() => {
  try { closeDB(); } catch { /* ignore */ }
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('lan_group_members 唯一键迁移', () => {
  it('旧结构库升级后：老行保留 + 同号跨实例可共存 + 幂等', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-migra-'));
    const dbPath = path.join(tmpDir, 'main.db');

    // 1) 手造旧结构
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE lan_group_members (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        numeric_id INTEGER,
        display_name TEXT,
        instance_id TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        joined_at INTEGER NOT NULL,
        agent_id TEXT,
        UNIQUE(group_id, user_id)
      );
    `);
    raw.prepare("INSERT INTO lan_group_members (id, group_id, user_id, numeric_id, display_name, instance_id, role, joined_at) VALUES ('old-row-1','g1','10001',10001,'Alice','instA','member',1)").run();
    const beforeCols = raw.prepare("SELECT sql FROM sqlite_master WHERE name='lan_group_members'").get() as any;
    expect(String(beforeCols.sql)).toMatch(/UNIQUE\(group_id, user_id\)/);
    raw.close();

    // 2) 走正常启动流程（initDB 里会跑迁移）
    await initDB(dbPath);
    const db = getDB();
    const ddl = (db.prepare("SELECT sql FROM sqlite_master WHERE name='lan_group_members'").get() as any).sql;
    expect(String(ddl)).toMatch(/UNIQUE\(group_id, instance_id, user_id\)/);

    // 老行还在，并补出新的 id 规则
    const rows = getLanGroupMembers('g1') as any[];
    expect(rows.length).toBe(1);
    expect(rows[0].user_id).toBe('10001');
    expect(rows[0].instance_id).toBe('instA');
    expect(rows[0].id).toBe('lgm-g1-instA-10001');

    // 3) 迁移后 B 机的 10001 能共存
    addLanGroupMember('g1', '10001', 10001, 'Bob', 'instB', 'member', undefined);
    expect(getLanGroupMembers('g1').length).toBe(2);

    // 4) 幂等
    expect(migrateLanGroupMembersInstanceKey()).toBe(false);
    expect(getLanGroupMembers('g1').length).toBe(2);
  });
});

"""在隔离目录中检查已解密、解包的 SQLite 副本，不连接生产数据库。"""
import argparse
from contextlib import closing
from pathlib import Path
import sqlite3


def verify(path):
    with closing(sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise RuntimeError("SQLite 完整性检查失败")
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise RuntimeError("存在损坏的外键引用")
        for table, column in (("accounts", "created_at"), ("comments", "ts"),
                              ("chat_messages", "ts"), ("hits", "ts")):
            count, newest = db.execute(f"SELECT COUNT(*), MAX({column}) FROM {table}").fetchone()
            print(f"{table}  {count} 行，最新时间戳 {newest}")
        print("SQLite 结构和外键检查通过。请对照备份时间核对行数及最新记录。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    verify(parser.parse_args().database)

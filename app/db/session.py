from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import sessionmaker

from app.core.config import get_settings


def is_file_sqlite_url(database_url: str) -> bool:
    return (
        database_url.startswith('sqlite:///')
        and ':memory:' not in database_url
        and 'mode=memory' not in database_url
    )


def configure_sqlite_engine(target_engine: Engine, database_url: str) -> None:
    if not database_url.startswith('sqlite'):
        return
    file_backed = is_file_sqlite_url(database_url)

    @event.listens_for(target_engine, 'connect')
    def _set_sqlite_pragmas(dbapi_connection, _connection_record) -> None:
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute('PRAGMA foreign_keys=ON')
            cursor.execute('PRAGMA busy_timeout=5000')
            if file_backed:
                cursor.execute('PRAGMA journal_mode=WAL')
                cursor.execute('PRAGMA synchronous=NORMAL')
        finally:
            cursor.close()


settings = get_settings()
connect_args = {'check_same_thread': False} if settings.database_url.startswith('sqlite') else {}
engine = create_engine(settings.database_url, pool_pre_ping=True, connect_args=connect_args)
configure_sqlite_engine(engine, settings.database_url)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, expire_on_commit=False)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()

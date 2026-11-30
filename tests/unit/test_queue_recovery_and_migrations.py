from datetime import datetime
from io import BytesIO
from pathlib import Path

from fastapi import UploadFile
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.orm import Session

from app.api import batches, exports, scans
from app.db.base import Base
from app.db.migrations import SCHEMA_VERSION, ensure_database_ready
from app.db.session import configure_sqlite_engine
from app.models import Export, ExportItem, KKMember, KKRecord, ScanAttempt, ScanBatch, ScanItem
from app.schemas.batch import BatchCreate, ScanItemIdsPayload
from app.schemas.export import ExportCreate
from app.services.batch_service import sync_batch_status
from app.services.deletion_service import cleanup_unfinished_scan_items, delete_scan_batch, delete_scan_item
from tests.unit.test_pdf_extraction import synthetic_kk_pdf


def test_batch_and_export_codes_never_collide_after_deletion():
    engine = create_engine('sqlite:///:memory:')
    Base.metadata.create_all(engine)
    session = Session(engine)
    try:
        first = batches.create_batch(BatchCreate(filenames=['a.pdf']), session)
        second = batches.create_batch(BatchCreate(filenames=['b.pdf']), session)
        delete_scan_batch(session, first['id'])
        third = batches.create_batch(BatchCreate(filenames=['c.pdf']), session)

        assert second['batch_code'] != third['batch_code']
        assert third['batch_code'].endswith('-0003')

        today = datetime.now().strftime('%Y%m%d')
        exp_batch = ScanBatch(batch_code=f'SCAN-{today}-0099', status='COMPLETED')
        item1 = ScanItem(batch=exp_batch, item_number=1, original_filename='1.pdf', status='APPROVED')
        item2 = ScanItem(batch=exp_batch, item_number=2, original_filename='2.pdf', status='APPROVED')
        kk1 = KKRecord(scan_item=item1, no_kk='3311111111111111', nama_kepala_keluarga='BUDI')
        kk2 = KKRecord(scan_item=item2, no_kk='3311111111111112', nama_kepala_keluarga='ANI')
        KKMember(kk_record=kk1, no_urut_kk=1, nik='3311111111111113', nama_lengkap='BUDI')
        KKMember(kk_record=kk2, no_urut_kk=1, nik='3311111111111114', nama_lengkap='ANI')
        session.add(exp_batch)
        session.commit()

        exp1 = exports.create_export(ExportCreate(mode='selected', scan_item_ids=[item1.id]), session)
        exp2 = exports.create_export(ExportCreate(mode='selected', scan_item_ids=[item2.id]), session)
        delete_scan_item(session, item1.id)

        item2_refreshed = session.get(ScanItem, item2.id)
        item2_refreshed.exported_at = None
        session.commit()

        exp3 = exports.create_export(ExportCreate(mode='selected', scan_item_ids=[item2.id]), session)
        assert exp1['export_code'].endswith('-0001')
        assert exp2['export_code'].endswith('-0002')
        assert exp3['export_code'].endswith('-0003')
    finally:
        session.close()


def test_cleanup_unfinished_scan_items_preserves_completed_results_and_prunes_empty_batches():
    engine = create_engine('sqlite:///:memory:')
    Base.metadata.create_all(engine)
    session = Session(engine)
    try:
        partial_batch = ScanBatch(batch_code='SCAN-TEST-PARTIAL', status='QUEUED')
        done_item = ScanItem(batch=partial_batch, item_number=1, original_filename='done.pdf', status='EXTRACTED')
        queued_item = ScanItem(batch=partial_batch, item_number=2, original_filename='stuck1.pdf', status='QUEUED')
        processing_item = ScanItem(batch=partial_batch, item_number=3, original_filename='stuck2.pdf', status='PROCESSING')
        KKRecord(scan_item=done_item, no_kk='3311111111111111', nama_kepala_keluarga='BUDI')

        empty_batch = ScanBatch(batch_code='SCAN-TEST-EMPTY', status='QUEUED')
        orphan_item = ScanItem(batch=empty_batch, item_number=1, original_filename='orphan.pdf', status='QUEUED')
        session.add_all([partial_batch, empty_batch])
        session.commit()

        partial_batch_id = partial_batch.id
        empty_batch_id = empty_batch.id
        done_id, queued_id, processing_id, orphan_id = done_item.id, queued_item.id, processing_item.id, orphan_item.id

        result = cleanup_unfinished_scan_items(
            session,
            [done_id, queued_id, processing_id, orphan_id, 'already-deleted-id'],
        )

        assert result['deleted_items'] == 3
        assert set(result['deleted_item_ids']) == {queued_id, processing_id, orphan_id}
        assert result['deleted_batches'] == 1
        assert result['deleted_batch_ids'] == [empty_batch_id]
        assert done_id in result['skipped_ids']

        assert session.get(ScanItem, done_id) is not None
        assert session.get(ScanBatch, partial_batch_id).status == 'COMPLETED'
        assert session.get(ScanBatch, empty_batch_id) is None
    finally:
        session.close()


def test_inspect_items_reports_existing_and_missing_ids():
    engine = create_engine('sqlite:///:memory:')
    Base.metadata.create_all(engine)
    session = Session(engine)
    try:
        batch = ScanBatch(batch_code='SCAN-INSPECT', status='QUEUED')
        item = ScanItem(batch=batch, item_number=1, original_filename='kk.pdf', status='QUEUED')
        session.add(batch)
        session.commit()

        payload = scans.inspect_items(ScanItemIdsPayload(item_ids=[item.id, 'missing-1']), session)
        assert item.id in payload['items']
        assert payload['items'][item.id]['status'] == 'QUEUED'
        assert payload['missing_ids'] == ['missing-1']
    finally:
        session.close()


def test_sqlite_migration_preserves_old_data_and_creates_backups(tmp_path: Path):
    db_path = tmp_path / 'kk_scanner.db'
    db_url = f'sqlite:///{db_path.as_posix()}'
    legacy_engine = create_engine(db_url, connect_args={'check_same_thread': False})
    configure_sqlite_engine(legacy_engine, db_url)
    Base.metadata.create_all(legacy_engine)

    with Session(legacy_engine) as session:
        completed_batch = ScanBatch(batch_code='SCAN-LEGACY-0001', status='QUEUED')
        approved_item = ScanItem(batch=completed_batch, item_number=1, original_filename='lama.pdf', status='APPROVED')
        record = KKRecord(scan_item=approved_item, no_kk='3311111111111111', nama_kepala_keluarga='WARGA LAMA')
        KKMember(kk_record=record, no_urut_kk=1, nik='3311111111111112', nama_lengkap='WARGA LAMA')

        interrupted_batch = ScanBatch(batch_code='SCAN-LEGACY-0002', status='QUEUED')
        stalled_item = ScanItem(batch=interrupted_batch, item_number=1, original_filename='macet.pdf', status='PROCESSING')
        attempt = ScanAttempt(scan_item=stalled_item, attempt_number=1, provider='native_pdf', model='v3', status='PROCESSING')
        session.add_all([completed_batch, interrupted_batch])
        session.flush()
        stalled_item.current_attempt_id = attempt.id
        exp = Export(export_code='EXP-LEGACY-0001', filename='legacy.xlsx', kk_count=1, row_count=1)
        session.add(exp)
        session.flush()
        session.add(ExportItem(export_id=exp.id, scan_item_id=approved_item.id))
        session.commit()

        completed_batch_id = completed_batch.id
        stalled_item_id = stalled_item.id
        attempt_id = attempt.id
    legacy_engine.dispose()

    upgraded_engine = create_engine(db_url, connect_args={'check_same_thread': False})
    configure_sqlite_engine(upgraded_engine, db_url)
    try:
        first_run = ensure_database_ready(upgraded_engine, db_url, app_version='1.2.0', is_desktop=True)
        assert first_run['schema_version'] == SCHEMA_VERSION
        assert first_run['backup_path'] is not None
        assert Path(first_run['backup_path']).is_file()

        with upgraded_engine.connect() as conn:
            assert conn.execute(text('PRAGMA user_version')).scalar() == SCHEMA_VERSION

        with Session(upgraded_engine) as session:
            assert session.scalar(select(func.count()).select_from(KKRecord)) == 1
            assert session.scalar(select(func.count()).select_from(KKMember)) == 1
            assert session.scalar(select(func.count()).select_from(Export)) == 1
            assert session.get(ScanBatch, completed_batch_id).status == 'COMPLETED'
            recovered = session.get(ScanItem, stalled_item_id)
            assert recovered.status == 'QUEUED'
            recovered_attempt = session.get(ScanAttempt, attempt_id)
            assert recovered_attempt.status == 'FAILED'
            assert recovered_attempt.failure_code == 'INTERRUPTED'

        same_version_run = ensure_database_ready(upgraded_engine, db_url, app_version='1.2.0', is_desktop=True)
        assert same_version_run['backup_path'] is None

        next_version_run = ensure_database_ready(upgraded_engine, db_url, app_version='1.3.0', is_desktop=True)
        assert next_version_run['backup_path'] is not None
        assert 'pre-app-1.3.0' in Path(next_version_run['backup_path']).name
    finally:
        upgraded_engine.dispose()


def test_sync_batch_status_reflects_item_states():
    engine = create_engine('sqlite:///:memory:')
    Base.metadata.create_all(engine)
    session = Session(engine)
    try:
        batch = ScanBatch(batch_code='SCAN-STATUS', status='QUEUED')
        item1 = ScanItem(batch=batch, item_number=1, original_filename='1.pdf', status='QUEUED')
        item2 = ScanItem(batch=batch, item_number=2, original_filename='2.pdf', status='QUEUED')
        session.add(batch)
        session.commit()

        assert sync_batch_status(session, batch.id) == 'QUEUED'
        item1.status = 'PROCESSING'
        assert sync_batch_status(session, batch.id) == 'PROCESSING'
        item1.status = 'EXTRACTED'
        assert sync_batch_status(session, batch.id) == 'PAUSED'
        item2.status = 'FAILED'
        assert sync_batch_status(session, batch.id) == 'COMPLETED'
        item1.status = 'FAILED'
        assert sync_batch_status(session, batch.id) == 'FAILED'
    finally:
        session.close()


def test_duplicate_document_creates_attempt_and_syncs_batch_status():
    import asyncio

    engine = create_engine('sqlite:///:memory:')
    Base.metadata.create_all(engine)
    session = Session(engine)
    try:
        batch = ScanBatch(batch_code='SCAN-DUP', status='QUEUED')
        first = ScanItem(batch=batch, item_number=1, original_filename='a.pdf', status='QUEUED')
        second = ScanItem(batch=batch, item_number=2, original_filename='b.pdf', status='QUEUED')
        session.add(batch)
        session.commit()

        pdf = synthetic_kk_pdf()
        asyncio.run(scans._process(first.id, UploadFile(file=BytesIO(pdf), filename='a.pdf'), session))
        dup = asyncio.run(scans._process(second.id, UploadFile(file=BytesIO(pdf), filename='b.pdf'), session))

        assert dup['status'] == 'FAILED'
        assert dup['failure_code'] == 'DUPLICATE_DOCUMENT'
        assert session.get(ScanBatch, batch.id).status == 'COMPLETED'
        dup_item = session.get(ScanItem, second.id)
        assert dup_item.current_attempt_id is not None
    finally:
        session.close()


def test_desktop_http_routes_inspect_and_cleanup(tmp_path: Path, monkeypatch):
    import re
    from fastapi.testclient import TestClient
    from sqlalchemy.orm import sessionmaker
    import app.db.session as db_session
    import app.main as app_main

    db_path = tmp_path / 'desktop_http.db'
    db_url = f'sqlite:///{db_path.as_posix()}'
    test_engine = create_engine(db_url, connect_args={'check_same_thread': False})
    configure_sqlite_engine(test_engine, db_url)
    test_session_local = sessionmaker(bind=test_engine, autoflush=False, autocommit=False, expire_on_commit=False)

    def override_get_db():
        db = test_session_local()
        try:
            yield db
        finally:
            db.close()

    monkeypatch.setattr(db_session, 'engine', test_engine)
    monkeypatch.setattr(db_session, 'SessionLocal', test_session_local)
    monkeypatch.setattr(app_main, 'engine', test_engine)
    monkeypatch.setattr(app_main.settings, 'environment', 'desktop')
    monkeypatch.setattr(app_main.settings, 'desktop_auto_login', True)
    app_main.app.dependency_overrides[db_session.get_db] = override_get_db

    try:
        with TestClient(app_main.app) as client:
            health = client.get('/healthz')
            assert health.status_code == 200
            assert health.json()['database'] == 'ok'

            scan_page = client.get('/scan')
            assert scan_page.status_code == 200
            assert '/static/js/batch-queue.js?v=' in scan_page.text
            assert '/static/css/app.css?v=' in scan_page.text

            static_asset = client.get('/static/js/batch-queue.js')
            assert static_asset.status_code == 200
            assert static_asset.headers.get('cache-control') == 'no-store'
            match = re.search(r'<meta name="csrf-token" content="([^"]+)"', scan_page.text)
            assert match is not None
            csrf = match.group(1)

            created = client.post('/api/batches', json={'filenames': ['one.pdf', 'two.pdf']}, headers={'X-CSRF-Token': csrf})
            assert created.status_code == 200
            batch_data = created.json()
            item_ids = [item['id'] for item in batch_data['items']]

            batches_page = client.get('/batches')
            assert batches_page.status_code == 200
            assert '2 menunggu' in batches_page.text

            detail_page = client.get(f"/batches/{batch_data['id']}")
            assert detail_page.status_code == 200

            inspected = client.post('/api/scan-items/inspect', json={'item_ids': [*item_ids, 'ghost-id']}, headers={'X-CSRF-Token': csrf})
            assert inspected.status_code == 200
            assert inspected.json()['missing_ids'] == ['ghost-id']

            cleaned = client.post('/api/scan-items/cleanup-unfinished', json={'item_ids': item_ids}, headers={'X-CSRF-Token': csrf})
            assert cleaned.status_code == 200
            assert cleaned.json()['deleted_items'] == 2
            assert cleaned.json()['deleted_batches'] == 1
    finally:
        app_main.app.dependency_overrides.clear()
        test_engine.dispose()

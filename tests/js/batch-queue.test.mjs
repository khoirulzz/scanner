import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source=readFileSync(new URL('../../app/static/js/batch-queue.js',import.meta.url),'utf8');

class ClassList{
  constructor(){this.values=new Set();}
  add(name){this.values.add(name);}
  remove(name){this.values.delete(name);}
  toggle(name,force){
    const active=force===undefined?!this.values.has(name):force;
    if(active)this.values.add(name);else this.values.delete(name);
    return active;
  }
  contains(name){return this.values.has(name);}
}

class Element{
  constructor(){
    this.classList=new ClassList();
    this.dataset={};
    this.disabled=false;
    this.innerHTML='';
    this.textContent='';
    this.value='';
    this.listeners={};
    this.buttons=[];
  }
  addEventListener(name,callback){this.listeners[name]=callback;}
  querySelectorAll(selector){
    if(selector==='.queue-remove')return this.buttons.filter(button=>button.kind==='remove');
    if(selector==='.queue-reselect')return this.buttons.filter(button=>button.kind==='reselect');
    return [];
  }
  contains(){return false;}
  click(){}
}

function response(ok,status,data){
  return {ok,status,json:async()=>data};
}

async function waitFor(predicate){
  const deadline=Date.now()+1500;
  while(!predicate()){
    if(Date.now()>deadline)throw new Error('Timed out waiting for batch queue state.');
    await new Promise(resolve=>setTimeout(resolve,1));
  }
}

function createHarness({
  count=0,
  initialRecords=[],
  inspectHandler=null,
  processHandler=null,
  healthOk=true,
  failAt=0,
}={}){
  const ids=[
    'galleryInput','reselectInput','pdfDropZone','uploadHint','selection',
    'queueList','queueHint','clearQueue','galleryBtn','resume','resumeBtn',
    'startBtn','processProgress','batchOutcome','outcomeTitle','outcomeSummary','outcomeLinks',
  ];
  const elements=Object.fromEntries(ids.map(id=>[id,new Element()]));
  elements.pdfDropZone.dataset.maxBatchItems='50';
  elements.selection.classList.add('hidden');
  elements.resume.classList.add('hidden');
  elements.processProgress.classList.add('hidden');
  elements.batchOutcome.classList.add('hidden');

  const store=new Map(initialRecords.map(record=>[record.id,record]));
  const removed=[];
  const stored=[];
  const cleanupCalls=[];
  const toasts=[];
  let serverHealthy=healthOk;
  let processCalls=0;
  let active=0;
  let maxActive=0;

  // Track rendered action buttons inside queueList for click simulation.
  let htmlBuffer='';
  Object.defineProperty(elements.queueList,'innerHTML',{
    get(){return htmlBuffer;},
    set(value){
      htmlBuffer=value;
      const buttons=[];
      for(const match of value.matchAll(/class="queue-(remove|reselect)" data-index="(\d+)"/g)){
        buttons.push({kind:match[1],dataset:{index:match[2]},disabled:false,onclick:null});
      }
      elements.queueList.buttons=buttons;
    },
  });

  const context={
    Blob,
    FormData,
    Promise,
    Set,
    Number,
    String,
    JSON,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    CSRF_TOKEN:'test-token',
    document:{getElementById:id=>elements[id]},
    navigator:{storage:{estimate:async()=>({quota:1_000_000_000,usage:0})}},
    showToast:message=>{toasts.push(message);},
    askDangerousAction:async()=>true,
    ImagePreprocessor:{
      prepare:async file=>({
        filename:file.name,
        blob:file.blob!==undefined?file.blob:new Blob(['%PDF-test'],{type:'application/pdf'}),
        sourceType:'pdf',
      }),
    },
    QueueDB:{
      all:async()=>[...store.values()],
      putMany:async records=>{
        stored.push(...records);
        for(const record of records)store.set(record.id,record);
      },
      put:async record=>{store.set(record.id,record);},
      remove:async id=>{
        removed.push(id);
        store.delete(id);
      },
      removeMany:async ids=>{
        removed.push(...ids);
        for(const id of ids)store.delete(id);
      },
    },
    fetch:async(url,options)=>{
      if(url==='/healthz'){
        if(!serverHealthy)throw new Error('ECONNREFUSED');
        return response(true,200,{status:'ok'});
      }
      if(url==='/api/batches'){
        const filenames=JSON.parse(options.body).filenames;
        return response(true,200,{id:'batch-1',items:filenames.map((filename,index)=>({id:`item-${index+1}`,filename}))});
      }
      if(url==='/api/scan-items/inspect'){
        const itemIds=JSON.parse(options.body).item_ids;
        if(inspectHandler)return inspectHandler(itemIds);
        return response(true,200,{
          items:Object.fromEntries(itemIds.map(id=>[id,{id,batch_id:'batch-1',status:'QUEUED',original_filename:`${id}.pdf`}])),
          missing_ids:[],
        });
      }
      if(url==='/api/scan-items/cleanup-unfinished'){
        const itemIds=JSON.parse(options.body).item_ids;
        cleanupCalls.push(itemIds);
        return response(true,200,{ok:true,deleted_items:itemIds.length});
      }
      processCalls++;
      active++;
      maxActive=Math.max(maxActive,active);
      await new Promise(resolve=>setTimeout(resolve,1));
      active--;
      if(processHandler)return processHandler(url,processCalls);
      if(failAt&&processCalls===failAt)return response(false,422,{detail:'Gangguan uji pada PDF.'});
      return response(true,200,{status:'EXTRACTED',failure_message:null});
    },
  };

  vm.runInContext(source,vm.createContext(context));
  const files=Array.from({length:count},(_,index)=>({name:`kk-${index+1}.pdf`}));
  return {
    elements,
    files,
    store,
    removed,
    stored,
    cleanupCalls,
    toasts,
    setServerHealthy(value){serverHealthy=value;},
    get processCalls(){return processCalls;},
    get maxActive(){return maxActive;},
  };
}

test('memproses 50 PDF satu per satu dan mempertahankan hasil di halaman scan',async()=>{
  const harness=createHarness({count:50});
  harness.elements.galleryInput.onchange({target:{files:harness.files}});
  await waitFor(()=>harness.elements.queueList.innerHTML.includes('kk-50.pdf'));
  await harness.elements.startBtn.onclick();

  assert.equal(harness.stored.length,50);
  assert.equal(harness.processCalls,50);
  assert.equal(harness.maxActive,1);
  assert.equal(harness.removed.length,50);
  assert.equal((harness.elements.queueList.innerHTML.match(/Buka hasil/g)||[]).length,50);
  assert.equal(harness.elements.outcomeTitle.textContent,'Proses batch selesai');
  assert.match(harness.elements.outcomeLinks.innerHTML,/Lihat hasil batch/);
});

test('server mati menjeda antrean dan melanjutkan sisa PDF setelah server kembali',async()=>{
  let shouldDrop=true;
  const harness=createHarness({
    count:4,
    processHandler:async(_url,call)=>{
      if(shouldDrop&&call>=2)throw new Error('network down');
      return response(true,200,{status:'EXTRACTED',failure_message:null});
    },
  });
  harness.setServerHealthy(false);
  harness.elements.galleryInput.onchange({target:{files:harness.files}});
  await waitFor(()=>harness.elements.queueList.innerHTML.includes('kk-4.pdf'));
  await harness.elements.startBtn.onclick();

  assert.equal(harness.processCalls,4); // 1 ok + 3 retry pada item ke-2
  assert.equal(harness.store.size,3);
  assert.match(harness.elements.queueList.innerHTML,/Dijeda/);
  assert.equal(harness.elements.resume.classList.contains('hidden'),false);

  shouldDrop=false;
  harness.setServerHealthy(true);
  await harness.elements.resumeBtn.onclick();

  assert.equal(harness.store.size,0);
  assert.equal((harness.elements.queueList.innerHTML.match(/Buka hasil/g)||[]).length,4);
  assert.equal(harness.elements.outcomeTitle.textContent,'Proses batch selesai');
});

test('item hilang atau terhapus 404 tidak menghentikan PDF antrean di belakangnya',async()=>{
  const harness=createHarness({
    initialRecords:[
      {id:'missing-1',batchId:'batch-1',filename:'hilang.pdf',blob:null,status:'PAUSED'},
      {id:'deleted-2',batchId:'batch-1',filename:'terhapus.pdf',blob:new Blob(['%PDF-2'],{type:'application/pdf'}),status:'PAUSED'},
      {id:'valid-3',batchId:'batch-1',filename:'normal.pdf',blob:new Blob(['%PDF-3'],{type:'application/pdf'}),status:'PAUSED'},
    ],
    processHandler:async url=>{
      if(url.includes('deleted-2'))return response(false,404,{detail:'Scan item tidak ditemukan.'});
      return response(true,200,{status:'EXTRACTED',failure_message:null});
    },
  });
  await waitFor(()=>harness.elements.queueList.innerHTML.includes('normal.pdf'));
  assert.match(harness.elements.queueList.innerHTML,/File hilang/);
  assert.match(harness.elements.queueList.innerHTML,/Pilih ulang PDF/);

  await harness.elements.resumeBtn.onclick();

  // item ke-3 tetap diproses walau item 1 hilang dan item 2 404!
  assert.equal(harness.processCalls,2);
  assert.equal(harness.store.has('deleted-2'),false);
  assert.equal(harness.store.has('valid-3'),false);
  assert.equal(harness.store.has('missing-1'),true);
  assert.match(harness.elements.queueList.innerHTML,/Siap diperiksa/);
  assert.equal(harness.elements.resumeBtn.disabled,true);
});

test('rekonsiliasi saat buka halaman membersihkan item terhapus/selesai dan Hapus antrean membersihkan item stuck',async()=>{
  const harness=createHarness({
    initialRecords:[
      {id:'done-1',batchId:'batch-1',filename:'selesai.pdf',blob:new Blob(['%PDF-1'],{type:'application/pdf'}),status:'PAUSED'},
      {id:'gone-2',batchId:'batch-1',filename:'dihapus.pdf',blob:new Blob(['%PDF-2'],{type:'application/pdf'}),status:'PAUSED'},
      {id:'stuck-3',batchId:'batch-1',filename:'macet.pdf',blob:null,status:'PAUSED'},
    ],
    inspectHandler:async()=>response(true,200,{
      items:{
        'done-1':{id:'done-1',batch_id:'batch-1',status:'EXTRACTED',original_filename:'selesai.pdf'},
        'stuck-3':{id:'stuck-3',batch_id:'batch-1',status:'QUEUED',original_filename:'macet.pdf'},
      },
      missing_ids:['gone-2'],
    }),
  });

  await waitFor(()=>harness.elements.queueList.innerHTML.includes('macet.pdf'));
  assert.equal(harness.store.has('done-1'),false);
  assert.equal(harness.store.has('gone-2'),false);
  assert.equal(harness.store.has('stuck-3'),true);
  assert.equal(harness.elements.clearQueue.textContent,'Hapus antrean');

  await harness.elements.clearQueue.onclick();

  assert.deepEqual(harness.cleanupCalls,[['stuck-3']]);
  assert.equal(harness.store.size,0);
  assert.equal(harness.elements.selection.classList.contains('hidden'),true);
});

test('memilih ulang PDF yang hilang mengaktifkan kembali pemrosesan item tersebut',async()=>{
  const harness=createHarness({
    initialRecords:[
      {id:'lost-1',batchId:'batch-1',filename:'hilang.pdf',blob:null,status:'PAUSED'},
    ],
  });

  await waitFor(()=>harness.elements.queueList.innerHTML.includes('Pilih ulang PDF'));
  const reselectButton=harness.elements.queueList.querySelectorAll('.queue-reselect')[0];
  reselectButton.onclick();
  await harness.elements.reselectInput.onchange({target:{files:[{name:'hilang.pdf'}]}});

  assert.equal(harness.elements.resumeBtn.disabled,false);
  assert.match(harness.elements.queueList.innerHTML,/Dijeda/);

  await harness.elements.resumeBtn.onclick();
  assert.equal(harness.processCalls,1);
  assert.equal(harness.store.size,0);
  assert.match(harness.elements.queueList.innerHTML,/Siap diperiksa/);
});

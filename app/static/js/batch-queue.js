(()=>{
  const galleryInput=document.getElementById('galleryInput');
  const reselectInput=document.getElementById('reselectInput');
  const dropZone=document.getElementById('pdfDropZone');
  const uploadHint=document.getElementById('uploadHint');
  const selection=document.getElementById('selection');
  const queueList=document.getElementById('queueList');
  const queueHint=document.getElementById('queueHint');
  const clearQueue=document.getElementById('clearQueue');
  const galleryButton=document.getElementById('galleryBtn');
  const resume=document.getElementById('resume');
  const resumeButton=document.getElementById('resumeBtn');
  const startButton=document.getElementById('startBtn');
  const progress=document.getElementById('processProgress');
  const outcome=document.getElementById('batchOutcome');
  const outcomeTitle=document.getElementById('outcomeTitle');
  const outcomeSummary=document.getElementById('outcomeSummary');
  const outcomeLinks=document.getElementById('outcomeLinks');
  const maxBatchItems=Number(dropZone.dataset.maxBatchItems)||50;
  const terminalStatuses=new Set(['EXTRACTED','REVIEW_REQUIRED','APPROVED','FAILED']);
  const statusLabels={
    READY:'Menunggu',
    PAUSED:'Dijeda',
    MISSING_FILE:'File hilang',
    PROCESSING:'Memproses',
    EXTRACTED:'Siap diperiksa',
    REVIEW_REQUIRED:'Perlu diperiksa',
    APPROVED:'Disetujui',
    FAILED:'Gagal',
  };
  let queue=[];
  let running=false;
  let reselectTargetIndex=null;
  let restorePromise=Promise.resolve();

  const toast=message=>typeof showToast==='function'?showToast(message):null;
  const escapeHtml=value=>String(value).replace(/[&<>'"]/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char]));
  const wait=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
  const isTerminal=item=>terminalStatuses.has(item.status);
  const unfinishedItems=()=>queue.filter(item=>item.id&&!isTerminal(item));
  const hasMissingFile=item=>Boolean(item.missingFile||item.status==='MISSING_FILE'||!(item.blob instanceof Blob));
  const isResumable=item=>Boolean(item.id&&!isTerminal(item)&&!hasMissingFile(item));

  async function removeLocalIds(ids){
    if(!ids.length)return;
    if(typeof QueueDB.removeMany==='function'){
      await QueueDB.removeMany(ids);
      return;
    }
    await Promise.allSettled(ids.map(id=>QueueDB.remove(id)));
  }

  async function verifyReadableBlob(blob){
    if(!(blob instanceof Blob)||!Number.isFinite(blob.size)||blob.size<=0)return false;
    try{
      if(typeof blob.slice==='function'){
        const slice=blob.slice(0,5);
        if(typeof slice.arrayBuffer==='function'){
          const head=await slice.arrayBuffer();
          return Boolean(head&&head.byteLength>0);
        }
      }
      if(typeof blob.arrayBuffer==='function'){
        const buffer=await blob.arrayBuffer();
        return Boolean(buffer&&buffer.byteLength>0);
      }
      return true;
    }catch{
      return false;
    }
  }

  async function materializeBlob(blob){
    if(!(blob instanceof Blob)||!Number.isFinite(blob.size)||blob.size<=0)return null;
    if(typeof blob.arrayBuffer!=='function')return blob;
    try{
      const bytes=await blob.arrayBuffer();
      if(!bytes||!bytes.byteLength)return null;
      return new Blob([bytes],{type:blob.type||'application/pdf'});
    }catch{
      return null;
    }
  }

  async function isServerHealthy(){
    try{
      const health=await fetch('/healthz',{cache:'no-store'});
      return Boolean(health&&health.ok);
    }catch{
      return false;
    }
  }

  async function api(url,options={}){
    options.headers={...(options.headers||{}),'X-CSRF-Token':CSRF_TOKEN};
    let response;
    try{
      response=await fetch(url,options);
    }catch(cause){
      const healthy=url!=='/healthz'&&await isServerHealthy();
      const error=new Error(healthy
        ?'Dokumen gagal dikirim ke server lokal. Periksa kembali file PDF ini.'
        :'Server lokal tidak dapat dihubungi.');
      error.serverDown=!healthy;
      error.retryable=!healthy;
      error.cause=cause;
      throw error;
    }
    let data={};
    try{data=await response.json();}catch{}
    if(!response.ok){
      const detail=typeof data.detail==='string'?data.detail:'Permintaan gagal.';
      const error=new Error(detail);
      error.status=response.status;
      error.notFound=response.status===404;
      error.authError=response.status===401||response.status===403;
      error.serverDown=response.status>=502;
      error.retryable=response.status===429||response.status>=500;
      throw error;
    }
    return data;
  }

  async function confirmAction(options){
    if(typeof askDangerousAction==='function')return await askDangerousAction(options);
    return true;
  }

  async function cleanupServerUnfinished(itemIds){
    if(!itemIds.length)return;
    await api('/api/scan-items/cleanup-unfinished',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({item_ids:itemIds}),
    });
  }

  function render(){
    const hasQueue=queue.length>0;
    const hasServerItems=queue.some(item=>item.id);
    const allFinished=hasQueue&&queue.every(isTerminal);
    const recoverable=unfinishedItems();
    const resumable=recoverable.filter(isResumable);
    const missingCount=recoverable.length-resumable.length;

    selection.classList.toggle('hidden',!hasQueue);
    startButton.classList.toggle('hidden',hasServerItems||allFinished);
    clearQueue.classList.toggle('hidden',!hasQueue||running);
    clearQueue.classList.toggle('danger-ghost',recoverable.length>0);
    clearQueue.textContent=recoverable.length>0?'Hapus antrean':'Kosongkan';
    startButton.textContent=`Proses ${queue.length} PDF`;
    startButton.disabled=running||!hasQueue||hasServerItems;
    clearQueue.disabled=running;

    resume.classList.toggle('hidden',running||recoverable.length===0);
    resumeButton.disabled=resumable.length===0;
    resumeButton.textContent=resumable.length>0
      ?`Lanjutkan ${resumable.length} PDF`
      :'Pilih ulang atau hapus file yang hilang';

    if(running){
      queueHint.textContent=`Memproses ${queue.length} PDF secara berurutan. Jangan tutup aplikasi.`;
    }else if(allFinished){
      queueHint.textContent='Semua dokumen sudah diproses. Buka hasilnya langsung dari daftar di bawah.';
    }else if(hasServerItems){
      const parts=[];
      if(resumable.length)parts.push(`${resumable.length} PDF siap dilanjutkan`);
      if(missingCount)parts.push(`${missingCount} PDF hilang perlu dipilih ulang atau dihapus`);
      queueHint.textContent=parts.join(', ')+'.';
    }else{
      queueHint.textContent=`${queue.length} PDF siap diproses satu per satu.`;
    }

    uploadHint.textContent=hasQueue&&!allFinished
      ?`${queue.length} PDF sudah berada dalam antrean.`
      :`Atau pilih PDF dari perangkat. Maksimal ${maxBatchItems} dokumen, masing-masing 8 MB.`;

    queueList.innerHTML=queue.map((item,index)=>{
      const size=item.blob&&Number.isFinite(item.blob.size)?`${(item.blob.size/1048576).toFixed(2)} MB`:'Salinan file hilang';
      const status=item.status||'READY';
      const message=item.message?`<small>${escapeHtml(item.message)}</small>`:`<small>${size} - PDF teks</small>`;
      const resultLink=item.id&&isTerminal(item)?`<a class="queue-result-link" href="/scans/${encodeURIComponent(item.id)}">Buka hasil</a>`:'';
      const reselectButton=!running&&item.id&&!isTerminal(item)&&hasMissingFile(item)
        ?`<button class="queue-reselect" data-index="${index}" type="button" aria-label="Pilih ulang ${escapeHtml(item.filename)}">Pilih ulang PDF</button>`
        :'';
      const removeButton=!running&&!isTerminal(item)
        ?`<button class="queue-remove" data-index="${index}" type="button" aria-label="Hapus ${escapeHtml(item.filename)}">Hapus</button>`
        :'';
      return `<div class="queue-item queue-item-${status.toLowerCase()}"><b>${index+1}</b><div class="queue-item-main"><strong>${escapeHtml(item.filename)}</strong>${message}</div><div class="queue-item-state"><span class="queue-status queue-status-${status.toLowerCase()}">${statusLabels[status]||escapeHtml(status)}</span>${resultLink}${reselectButton}${removeButton}</div></div>`;
    }).join('');

    queueList.querySelectorAll('.queue-reselect').forEach(button=>button.onclick=()=>{
      if(running||!reselectInput)return;
      reselectTargetIndex=Number(button.dataset.index);
      reselectInput.value='';
      reselectInput.click();
    });

    queueList.querySelectorAll('.queue-remove').forEach(button=>button.onclick=async()=>{
      if(running)return;
      const index=Number(button.dataset.index);
      const target=queue[index];
      if(!target)return;
      if(!target.id){
        queue.splice(index,1);
        render();
        return;
      }
      button.disabled=true;
      try{
        await cleanupServerUnfinished([target.id]);
      }catch(error){
        button.disabled=false;
        toast(error.message||'Gagal menghapus item dari server.');
        return;
      }
      try{await removeLocalIds([target.id]);}catch{}
      queue.splice(index,1);
      if(!queue.some(item=>item.id))outcome.classList.add('hidden');
      else renderOutcome(unfinishedItems().length>0);
      render();
      toast(`${target.filename} dihapus dari antrean.`);
    });
  }

  function renderOutcome(paused=false){
    const serverItems=queue.filter(item=>item.id);
    if(!serverItems.length){
      outcome.classList.add('hidden');
      return;
    }
    const finished=serverItems.filter(isTerminal).length;
    const failed=serverItems.filter(item=>item.status==='FAILED').length;
    const successful=serverItems.filter(item=>['EXTRACTED','REVIEW_REQUIRED','APPROVED'].includes(item.status)).length;
    const missing=serverItems.filter(item=>!isTerminal(item)&&hasMissingFile(item)).length;
    outcome.classList.remove('hidden');
    outcome.classList.toggle('is-paused',paused);
    outcomeTitle.textContent=paused?'Antrean belum selesai':'Proses batch selesai';
    outcomeSummary.textContent=paused
      ?`${finished} dari ${serverItems.length} PDF sudah selesai.${missing?` ${missing} berkas hilang salinannya — pilih ulang atau hapus dari antrean.`:' Lanjutkan antrean atau hapus item yang bermasalah.'}`
      :`${successful} PDF berhasil dibaca${failed?`, ${failed} gagal dan perlu diperiksa`:''}. Hasil tetap tampil di halaman ini.`;
    const batchIds=[...new Set(serverItems.map(item=>item.batchId).filter(Boolean))];
    outcomeLinks.innerHTML=batchIds.map((batchId,index)=>`<a class="btn primary" href="/batches/${encodeURIComponent(batchId)}">${batchIds.length===1?'Lihat hasil batch':`Lihat batch ${index+1}`}</a>`).join('');
  }

  function canAddFiles(){
    if(running)return false;
    if(unfinishedItems().length){
      toast('Selesaikan, lanjutkan, atau hapus antrean sebelumnya sebelum membuat batch baru.');
      return false;
    }
    if(queue.length&&queue.every(isTerminal)){
      queue=[];
      outcome.classList.add('hidden');
      render();
    }
    return true;
  }

  async function add(files){
    await restorePromise;
    if(!canAddFiles())return;
    const incoming=[...files];
    const available=maxBatchItems-queue.length;
    if(available<=0){
      toast(`Maksimal ${maxBatchItems} dokumen dalam satu batch.`);
      return;
    }
    const candidates=incoming.slice(0,available);
    if(candidates.length<incoming.length)toast(`Hanya ${available} dokumen yang ditambahkan agar batch maksimal ${maxBatchItems} PDF.`);
    let added=0;
    for(const file of candidates){
      try{
        const item=await ImagePreprocessor.prepare(file);
        if(item.sourceType!=='pdf')throw new Error('Gunakan PDF KK dengan teks selectable.');
        queue.push({...item,status:'READY',missingFile:false,message:''});
        added++;
      }catch(error){toast(error.message);}
    }
    if(added)render();
  }

  function setDragging(active){
    dropZone.classList.toggle('is-dragging',active);
    if(active)uploadHint.textContent='Lepaskan PDF untuk menambahkannya ke antrean.';
  }

  async function ensureStorageCapacity(items){
    if(!navigator.storage||typeof navigator.storage.estimate!=='function')return;
    const estimate=await navigator.storage.estimate();
    const needed=items.reduce((total,item)=>total+(item.blob?.size||0),0);
    if(Number.isFinite(estimate.quota)&&Number.isFinite(estimate.usage)&&estimate.usage+needed>estimate.quota){
      throw new Error('Penyimpanan lokal tidak cukup untuk menyimpan antrean ini. Kosongkan ruang disk lalu coba lagi.');
    }
  }

  async function attachBatch(batch){
    if(batch.items.length!==queue.length)throw new Error('Jumlah dokumen dari server tidak sesuai dengan antrean. Muat ulang aplikasi lalu coba kembali.');
    const records=batch.items.map((batchItem,index)=>({
      id:batchItem.id,
      batchId:batch.id,
      filename:queue[index].filename,
      blob:queue[index].blob,
      sourceType:'pdf',
      status:'READY',
      missingFile:false,
      message:'Menunggu giliran diproses.',
      stored:true,
    }));
    try{
      await QueueDB.putMany(records);
    }catch{
      records.forEach(record=>{record.stored=false;});
      toast('Pemulihan antrean setelah restart tidak tersedia, tetapi batch ini tetap akan diproses sekarang.');
    }
    queue=records;
    render();
    return records;
  }

  async function processRequest(item,position,total){
    let lastError;
    for(let attempt=1;attempt<=3;attempt++){
      try{
        const formData=new FormData();
        formData.append('file',item.blob,item.filename);
        return await api(`/api/scan-items/${encodeURIComponent(item.id)}/process`,{method:'POST',body:formData});
      }catch(error){
        lastError=error;
        if(!error.retryable||attempt===3)throw error;
        const delay=attempt===1?600:1500;
        progress.textContent=`Koneksi terganggu pada PDF ${position} dari ${total}. Mencoba lagi...`;
        await wait(delay);
      }
    }
    throw lastError;
  }

  async function processRecords(records){
    progress.classList.remove('hidden');
    outcome.classList.add('hidden');
    let haltedByServer=false;
    for(const item of [...records]){
      if(!queue.includes(item)||isTerminal(item))continue;
      const position=queue.indexOf(item)+1;
      const readable=await verifyReadableBlob(item.blob);
      if(!readable){
        item.status='MISSING_FILE';
        item.missingFile=true;
        item.blob=null;
        item.message='Salinan PDF lokal hilang atau tidak dapat dibaca. Pilih ulang PDF atau hapus dari antrean.';
        if(item.stored!==false){
          try{await QueueDB.put(item);}catch{}
        }
        render();
        toast(`${item.filename}: salinan PDF lokal hilang.`);
        continue;
      }
      try{
        item.status='PROCESSING';
        item.missingFile=false;
        item.message='Sedang membaca data KK...';
        progress.textContent=`Memproses ${position} dari ${queue.length}: ${item.filename}`;
        render();
        const result=await processRequest(item,position,queue.length);
        item.status=result.status||'FAILED';
        item.message=result.failure_message||(item.status==='REVIEW_REQUIRED'?'Data terbaca dan perlu diperiksa.':'Data KK berhasil dibaca.');
        if(item.stored!==false){
          try{
            await removeLocalIds([item.id]);
            item.stored=false;
          }catch{
            item.message+=' Hasil sudah aman di aplikasi, tetapi salinan antrean lokal belum dapat dibersihkan.';
          }
        }
        render();
      }catch(error){
        if(error.notFound){
          try{await removeLocalIds([item.id]);}catch{}
          const removeAt=queue.indexOf(item);
          if(removeAt!==-1)queue.splice(removeAt,1);
          render();
          toast(`${item.filename} sudah dihapus dari daftar hasil dan dibersihkan dari antrean.`);
          continue;
        }
        item.status='PAUSED';
        item.message=error.authError
          ?'Sesi halaman kedaluwarsa. Muat ulang aplikasi lalu lanjutkan antrean.'
          :(error.message||'Pemrosesan terhenti. Silakan lanjutkan kembali.');
        if(item.stored!==false){
          try{await QueueDB.put(item);}catch{}
        }
        render();
        toast(`${item.filename}: ${item.message}`);
        if(error.serverDown||error.authError){
          haltedByServer=true;
          break;
        }
      }
    }
    progress.classList.add('hidden');
    renderOutcome(haltedByServer||unfinishedItems().length>0);
    return !haltedByServer&&unfinishedItems().length===0;
  }

  function openPicker(event){
    if(event)event.stopPropagation();
    if(canAddFiles())galleryInput.click();
  }

  galleryInput.onchange=event=>{add(event.target.files);galleryInput.value='';};
  if(reselectInput){
    reselectInput.onchange=async event=>{
      const file=event.target.files?.[0];
      const index=reselectTargetIndex;
      reselectTargetIndex=null;
      reselectInput.value='';
      if(!file||index===null||!queue[index])return;
      const target=queue[index];
      try{
        const prepared=await ImagePreprocessor.prepare(file);
        if(prepared.sourceType!=='pdf')throw new Error('Gunakan PDF KK dengan teks selectable.');
        target.blob=prepared.blob;
        target.missingFile=false;
        target.status='PAUSED';
        target.message='PDF dipilih ulang dan siap dilanjutkan.';
        if(target.stored!==false)await QueueDB.put(target);
        render();
        renderOutcome(unfinishedItems().length>0);
        toast(`${target.filename} berhasil dipasang kembali.`);
      }catch(error){
        toast(error.message||'File PDF tidak dapat dipakai.');
      }
    };
  }
  galleryButton.onclick=openPicker;
  dropZone.onclick=openPicker;
  dropZone.onkeydown=event=>{
    if(event.key==='Enter'||event.key===' '){event.preventDefault();openPicker(event);}
  };
  for(const eventName of ['dragenter','dragover'])dropZone.addEventListener(eventName,event=>{
    event.preventDefault();
    event.stopPropagation();
    setDragging(true);
  });
  for(const eventName of ['dragleave','dragend'])dropZone.addEventListener(eventName,event=>{
    event.preventDefault();
    event.stopPropagation();
    if(!dropZone.contains(event.relatedTarget))setDragging(false);
  });
  dropZone.addEventListener('drop',event=>{
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    add(event.dataTransfer.files);
  });

  clearQueue.onclick=async()=>{
    await restorePromise;
    if(running)return;
    const unfinished=unfinishedItems();
    if(!unfinished.length){
      queue=[];
      outcome.classList.add('hidden');
      render();
      return;
    }
    const confirmed=await confirmAction({
      title:'Hapus antrean yang tertunda?',
      message:`${unfinished.length} berkas yang belum selesai akan dihapus dari antrean dan dibersihkan dari daftar menunggu di server. Data KK yang sudah berhasil dibaca tetap aman.`,
      confirmLabel:'Hapus antrean',
    });
    if(!confirmed)return;
    const ids=unfinished.map(item=>item.id);
    clearQueue.disabled=true;
    try{
      await cleanupServerUnfinished(ids);
    }catch(error){
      clearQueue.disabled=false;
      toast(error.message||'Gagal membersihkan antrean di server.');
      return;
    }
    try{await removeLocalIds(ids);}catch{}
    const removedSet=new Set(ids);
    queue=queue.filter(item=>!removedSet.has(item.id));
    if(!queue.length)outcome.classList.add('hidden');
    else renderOutcome(false);
    render();
    toast('Antrean yang tertunda berhasil dihapus.');
  };

  startButton.onclick=async()=>{
    await restorePromise;
    if(running||!queue.length||queue.some(item=>item.id))return;
    running=true;
    render();
    try{
      for(const item of queue){
        const standalone=await materializeBlob(item.blob);
        if(!standalone)throw new Error(`File ${item.filename} tidak dapat dibaca. Hapus lalu pilih ulang.`);
        item.blob=standalone;
      }
      await ensureStorageCapacity(queue);
      const filenames=queue.map(item=>item.filename);
      const batch=await api('/api/batches',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({filenames})});
      const records=await attachBatch(batch);
      await processRecords(records);
    }catch(error){
      toast(error.message);
    }finally{
      running=false;
      progress.classList.add('hidden');
      render();
    }
  };

  resumeButton.onclick=async()=>{
    await restorePromise;
    if(running)return;
    const records=unfinishedItems().filter(isResumable);
    if(!records.length){
      if(unfinishedItems().length)toast('Pilih ulang file PDF yang hilang atau hapus berkas bermasalah dari antrean.');
      return;
    }
    running=true;
    records.forEach(item=>{if(item.status==='PAUSED')item.status='READY';});
    render();
    try{
      await processRecords(records);
    }finally{
      running=false;
      progress.classList.add('hidden');
      render();
    }
  };

  restorePromise=(async()=>{
    const records=await QueueDB.all();
    const staleIds=records.filter(item=>!item||!item.id||terminalStatuses.has(item.status)).map(item=>item?.id).filter(Boolean);
    let active=records.filter(item=>item&&item.id&&!terminalStatuses.has(item.status));

    if(active.length){
      try{
        const inspected=await api('/api/scan-items/inspect',{
          method:'POST',
          headers:{'Content-Type':'application/json'},
          body:JSON.stringify({item_ids:active.map(item=>item.id)}),
        });
        const missingSet=new Set(inspected.missing_ids||[]);
        const serverItems=inspected.items||{};
        const reconciled=[];
        for(const item of active){
          const serverInfo=serverItems[item.id];
          if(missingSet.has(item.id)||!serverInfo||terminalStatuses.has(serverInfo.status)){
            staleIds.push(item.id);
            continue;
          }
          reconciled.push({
            ...item,
            batchId:item.batchId||serverInfo.batch_id,
            filename:item.filename||serverInfo.original_filename||'dokumen.pdf',
          });
        }
        active=reconciled;
      }catch{}
    }

    if(staleIds.length){
      try{await removeLocalIds([...new Set(staleIds)]);}catch{}
    }

    const restored=[];
    for(const item of active){
      const standalone=await materializeBlob(item.blob);
      if(standalone){
        const normalized={
          ...item,
          blob:standalone,
          status:'PAUSED',
          missingFile:false,
          message:'Antrean dipulihkan dan siap dilanjutkan.',
          stored:true,
        };
        try{await QueueDB.put(normalized);}catch{}
        restored.push(normalized);
      }else{
        const broken={
          ...item,
          blob:null,
          status:'MISSING_FILE',
          missingFile:true,
          message:'Salinan PDF lokal hilang atau tidak dapat dibaca. Pilih ulang PDF atau hapus dari antrean.',
          stored:true,
        };
        try{await QueueDB.put(broken);}catch{}
        restored.push(broken);
      }
    }

    queue=restored;
    if(queue.length){
      render();
      renderOutcome(true);
    }else if(staleIds.length){
      render();
    }
  })().catch(()=>toast('Antrean lokal sebelumnya tidak dapat dibuka.'));
  render();
})();

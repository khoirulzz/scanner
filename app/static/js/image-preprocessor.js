const ImagePreprocessor=(()=>{
  async function readStandalonePdfBlob(file){
    if(typeof file.arrayBuffer==='function'){
      let bytes;
      try{
        bytes=await file.arrayBuffer();
      }catch{
        throw new Error('File PDF tidak dapat dibaca. Pastikan file masih ada dan tidak terkunci.');
      }
      if(!bytes||!bytes.byteLength){
        throw new Error('File PDF kosong atau rusak.');
      }
      return new Blob([bytes],{type:'application/pdf'});
    }
    return file;
  }

  async function prepare(file){
    if(file.type==='application/pdf'||file.name.toLowerCase().endsWith('.pdf')){
      if(file.size>8*1024*1024)throw new Error('PDF melebihi 8 MB');
      const blob=await readStandalonePdfBlob(file);
      return{blob,filename:file.name,sourceType:'pdf'};
    }
    if(!file.type.startsWith('image/'))throw new Error('Gunakan PDF, JPG, PNG, atau WebP');
    if(file.size>20*1024*1024)throw new Error('File melebihi 20 MB');
    const b=await createImageBitmap(file,{imageOrientation:'from-image'});
    let scale=Math.min(1,2560/Math.max(b.width,b.height)),w=Math.round(b.width*scale),h=Math.round(b.height*scale);
    const c=document.createElement('canvas');c.width=w;c.height=h;
    const x=c.getContext('2d',{alpha:false});x.fillStyle='#fff';x.fillRect(0,0,w,h);x.drawImage(b,0,0,w,h);b.close();
    let q=.9,blob;
    do{blob=await new Promise(r=>c.toBlob(r,'image/jpeg',q));q-=.03}while(blob&&blob.size>3*1024*1024&&q>=.8);
    return{blob,filename:file.name.replace(/\.[^.]+$/,'.jpg'),width:w,height:h,sourceType:'image'};
  }
  return{prepare};
})();

import test from "node:test";
import assert from "node:assert/strict";
import QRCode from "qrcode";
import {createCameraQrReader} from "../lib/qr-camera.ts";

test("camera fallback decodes a genuine UAT QR frame without native BarcodeDetector", async () => {
  const payload="SOF-UAT:11111111-1111-4111-8111-111111111111";
  const qr=QRCode.create(payload,{errorCorrectionLevel:"M"});
  const scale=6,side=(qr.modules.size+8)*scale;
  const bytes=new Uint8ClampedArray(side*side*4).fill(255);
  for(let y=0;y<side;y++)for(let x=0;x<side;x++) {
    const row=Math.floor(y/scale)-4,col=Math.floor(x/scale)-4;
    if(row>=0&&col>=0&&row<qr.modules.size&&col<qr.modules.size&&qr.modules.get(row,col)) {
      const i=(y*side+x)*4;bytes[i]=bytes[i+1]=bytes[i+2]=0;
    }
  }
  const previous={window:globalThis.window,document:globalThis.document};
  let drew=false;
  globalThis.window={};globalThis.document={createElement:()=>({getContext:()=>({drawImage(){drew=true;},getImageData:()=>({data:bytes,width:side,height:side})})})};
  try {
    const read=await createCameraQrReader();
    assert.equal(await read({readyState:1,videoWidth:0,videoHeight:0}),null);
    assert.equal(drew,false);
    assert.equal(await read({readyState:2,videoWidth:side,videoHeight:side}),payload);
    assert.equal(drew,true);
  } finally {globalThis.window=previous.window;globalThis.document=previous.document;}
});

test("native QR reader retains its detection result",async()=>{
  const previous=globalThis.window;
  globalThis.window={BarcodeDetector:class{async detect(){return[{rawValue:"native-test"}]}}};
  try {assert.equal(await (await createCameraQrReader())({}),"native-test");}
  finally{globalThis.window=previous;}
});

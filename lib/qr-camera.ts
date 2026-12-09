type Detector = { detect(source: HTMLVideoElement): Promise<Array<{rawValue:string}>> };
export async function createCameraQrReader() {
  const Native = (window as unknown as {BarcodeDetector?: new(options:{formats:string[]})=>Detector}).BarcodeDetector;
  if (Native) {
    try {
      const detector = new Native({formats:["qr_code"]});
      return async (video:HTMLVideoElement) => (await detector.detect(video))[0]?.rawValue ?? null;
    } catch { /* Some browsers expose the API without QR support. */ }
  }
  const {default:decode}=await import("jsqr");
  const canvas=document.createElement("canvas");
  const context=canvas.getContext("2d",{willReadFrequently:true});
  if(!context) throw new Error("Camera frame reader unavailable");
  return async (video:HTMLVideoElement) => {
    if(video.readyState<2 || !video.videoWidth || !video.videoHeight) return null;
    const ratio=Math.min(1,960/video.videoWidth);
    canvas.width=Math.round(video.videoWidth*ratio);canvas.height=Math.round(video.videoHeight*ratio);
    context.drawImage(video,0,0,canvas.width,canvas.height);
    const frame=context.getImageData(0,0,canvas.width,canvas.height);
    return decode(frame.data,frame.width,frame.height,{inversionAttempts:"attemptBoth"})?.data ?? null;
  };
}

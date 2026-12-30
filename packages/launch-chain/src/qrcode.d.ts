declare module 'qrcode' {
  const QRCode: {
    toBuffer(text: string, options: {type: 'png'; errorCorrectionLevel: 'M'; margin: number; scale: number}): Promise<Buffer>;
    toString(text: string, options: {type: 'terminal'; small: boolean; errorCorrectionLevel: 'M'}): Promise<string>;
  }
  export default QRCode
}

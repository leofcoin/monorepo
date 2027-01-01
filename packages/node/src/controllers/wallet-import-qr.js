import QrScanner from 'qr-scanner'
import { normalizeH3Profile } from './pq-h3-wallet-session.js'

const MAX_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_QR_BYTES = 4096
const MAX_SIDE = 4096
const MAX_PIXELS = 12000000

/** QR import is deliberately not a generic URL/payment/recovery-phrase scanner. */
export function parseH3WalletQr(value, expectedChainId) {
  if (typeof value !== 'string' || value.length > MAX_QR_BYTES || !value.trimStart().startsWith('{') ||
      new TextEncoder().encode(value).length > MAX_QR_BYTES) throw Error('This QR is not an encrypted wallet backup within the allowed size.')
  let profile
  try { profile = normalizeH3Profile(value) } catch { throw Error('This QR is not a valid encrypted wallet profile.') }
  if (profile.chainId !== expectedChainId) throw Error('This wallet belongs to a different chain.')
  return profile
}

/** Reject overlarge image headers before invoking the browser image decoder.
 * Only PNG/JPEG screenshots/photos are accepted, never SVG or external URLs. */
export function inspectWalletQrImage(raw) {
  if (!(raw instanceof Uint8Array) || raw.length < 24 || raw.length > MAX_IMAGE_BYTES) throw Error('Select a PNG or JPEG up to 4 MB.')
  const b = raw, v = new DataView(b.buffer,b.byteOffset,b.byteLength)
  let width, height, type
  if (b[0]===137 && b[1]===80 && b[2]===78 && b[3]===71 && b[4]===13 && b[5]===10 && b[6]===26 && b[7]===10 &&
      v.getUint32(8)===13 && b[12]===73 && b[13]===72 && b[14]===68 && b[15]===82) {
    width=v.getUint32(16); height=v.getUint32(20); type='image/png'
  } else if (b[0]===255 && b[1]===216) {
    const sof=new Set([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf])
    let at=2
    while (at+4<=b.length && b[at]===255) {
      while(at<b.length && b[at]===255)at++
      if(at+2>=b.length)break
      const marker=b[at++]; if(marker===0xda || marker===0xd9 || marker===0)break
      if(marker===1 || marker>=0xd0&&marker<=0xd7)continue
      const length=v.getUint16(at)
      if(length<2 || at+length>b.length)break
      if(sof.has(marker)) {
        if(length<8)break
        height=v.getUint16(at+3); width=v.getUint16(at+5); type='image/jpeg'; break
      }
      at+=length
    }
  }
  if(!type || !width || !height || width>MAX_SIDE || height>MAX_SIDE || width*height>MAX_PIXELS)
    throw Error('Select a PNG or JPEG with valid dimensions (maximum 4096 px per side and 12 megapixels).')
  return {width,height,type}
}

export async function decodeH3WalletQrImage(file, expectedChainId) {
  if (!(file instanceof Blob) || !file.size || file.size>MAX_IMAGE_BYTES) throw Error('Select a PNG or JPEG up to 4 MB.')
  const bytes=new Uint8Array(await file.arrayBuffer()), meta=inspectWalletQrImage(bytes)
  const bitmap=await createImageBitmap(new Blob([bytes],{type:meta.type}))
  try {
    if(bitmap.width>MAX_SIDE || bitmap.height>MAX_SIDE || bitmap.width*bitmap.height>MAX_PIXELS) throw Error('QR image dimensions exceed the local decoding limit.')
    // Dense wallet QR images need more pixels than the default camera crop.
    const scale=Math.min(1,1800/Math.max(bitmap.width,bitmap.height))
    let result
    try { result=await QrScanner.scanImage(bitmap,{returnDetailedScanResult:true,scanRegion:{x:0,y:0,width:bitmap.width,height:bitmap.height,
      downScaledWidth:Math.max(1,Math.round(bitmap.width*scale)),downScaledHeight:Math.max(1,Math.round(bitmap.height*scale))},alsoTryWithoutScanRegion:false}) }
    catch { throw Error('No readable QR code found. Use a sharp, complete image of the wallet QR.') }
    return parseH3WalletQr(result.data,expectedChainId)
  } finally { bitmap.close() }
}

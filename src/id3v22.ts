// ID3v2.2, the tag of early iTunes: three-letter names and no frame flags. The
// contents are those of ID3v2.3, so the same frames get their newer names here.
// TagLib does that too, but loses some and gives others the wrong name.
import { Buffer } from 'node:buffer';
import { TagWriteRefusedError } from './tag-refusal.ts';

const names = new Map(
  ('BUF:RBUF CNT:PCNT COM:COMM CRA:AENC EQU:EQUA ETC:ETCO GEO:GEOB GP1:GRP1 ' +
    'IPL:IPLS MCI:MCDI MLL:MLLT MVI:MVIN MVN:MVNM PCS:PCST PIC:APIC POP:POPM ' +
    'REV:RVRB RVA:RVAD SLT:SYLT STC:SYTC TAL:TALB TBP:TBPM TCM:TCOM TCO:TCON ' +
    'TCP:TCMP TCR:TCOP TCT:TCAT TDA:TDAT TDR:TDRL TDS:TDES TDY:TDLY TEN:TENC ' +
    'TFT:TFLT TID:TGID TIM:TIME TKE:TKEY TKW:TKWD TLA:TLAN TLE:TLEN TMT:TMED ' +
    'TOA:TOPE TOF:TOFN TOL:TOLY TOR:TORY TOT:TOAL TP1:TPE1 TP2:TPE2 TP3:TPE3 ' +
    'TP4:TPE4 TPA:TPOS TPB:TPUB TRC:TSRC TRD:TRDA TRK:TRCK TS2:TSO2 TSA:TSOA ' +
    'TSC:TSOC TSI:TSIZ TSP:TSOP TSS:TSSE TST:TSOT TT1:TIT1 TT2:TIT2 TT3:TIT3 ' +
    'TXT:TEXT TXX:TXXX TYE:TYER UFI:UFID ULT:USLT WAF:WOAF WAR:WOAR WAS:WOAS ' +
    'WCM:WCOM WCP:WCOP WFD:WFED WPB:WPUB WXX:WXXX')
    .split(' ').map((pair) => pair.split(':') as [string, string]),
);
const pictureTypes = new Map([['PNG', 'image/png'], ['JPG', 'image/jpeg']]);

const ascii = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

/** The one frame that is built in another way: its picture's type has three
 * letters here. */
function picture(data: Uint8Array): Uint8Array {
  const type = pictureTypes.get(ascii(data.subarray(1, 4)).toUpperCase());
  if (!type) {
    throw new TagWriteRefusedError('ID3v2.2 picture of another type', 'id3v22');
  }
  return Buffer.concat([
    data.subarray(0, 1),
    Buffer.from(`${type}\0`),
    data.subarray(4),
  ]);
}

/** The same tag as ID3v2.3. Whatever has no name there refuses the file. */
export function upgradeId3v22(tag: Uint8Array): Uint8Array {
  if (tag[5]) throw new TagWriteRefusedError('Packed ID3v2.2 tag', 'id3v22');
  const frames: Uint8Array[] = [];
  for (let at = 10; at < tag.length && tag[at] !== 0;) {
    const id = ascii(tag.subarray(at, at + 3));
    const start = at + 6;
    const end = start + tag[at + 3] * 65536 + tag[at + 4] * 256 + tag[at + 5];
    if (!/^[A-Z0-9]{3}$/.test(id) || !(end > start) || end > tag.length) {
      throw new TagWriteRefusedError('Damaged ID3v2.2 frame', 'damaged_tags');
    }
    const name = names.get(id);
    if (!name) {
      throw new TagWriteRefusedError(`No newer name for ${id}`, 'id3v22');
    }
    const data = tag.subarray(start, end);
    const body = id === 'PIC' ? picture(data) : data;
    const head = Buffer.alloc(10);
    head.write(name, 'latin1');
    head.writeUInt32BE(body.length, 4);
    frames.push(head, body);
    at = end;
  }
  const size = frames.reduce((sum, bytes) => sum + bytes.length, 0);
  return new Uint8Array(Buffer.concat([
    Buffer.from('ID3\x03\0\0', 'latin1'),
    Buffer.from([21, 14, 7, 0].map((bits) => size >> bits & 127)),
    ...frames,
  ]));
}

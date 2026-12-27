export type PqH2LedgerBody={block:Uint8Array;round:bigint;transactions:Uint8Array[]}
export type PqH2LedgerCommit=PqH2LedgerBody & {certificate:Uint8Array}
export type PqH2LedgerPreview=PqH2LedgerBody & {proposal:Uint8Array}
export type PqH2LedgerTip={index:bigint;id:string}
export type PqH2LedgerResult=PqH2LedgerTip & {transactions:number}
export type PqH2LedgerPreviewResult=PqH2LedgerResult & {round:bigint;parent:string;preview:true}
export type PqH2LedgerSnapshot={
 profile:string;chainId:string;tip:string;nonces:[string,number][];committed:string[]
 snapshot:{lastBlock:{index:number|bigint;hash:string;previousHash:string};states:Record<string,unknown>;info:Record<string,bigint>}
}
export declare class PqH2Ledger {
 private constructor()
 static create(root:string,genesisBytes:Uint8Array,expectedChainId:string):Promise<PqH2Ledger>
 static open(root:string,genesisBytes:Uint8Array,expectedChainId:string,minimumTip?:PqH2LedgerTip):Promise<PqH2Ledger>
 static withCurrentTip<T>(ledger:PqH2Ledger,action:(tip:Readonly<PqH2LedgerTip>)=>Promise<T>):Promise<T>
 static withVerifiedPreview<T>(ledger:PqH2Ledger,input:PqH2LedgerPreview,action:(preview:Readonly<PqH2LedgerPreviewResult>,tip:Readonly<PqH2LedgerTip>)=>Promise<T>):Promise<T>
 get chainId():string
 snapshot():Promise<PqH2LedgerSnapshot>
 tip():Promise<PqH2LedgerTip>
 record(index:bigint):Promise<PqH2LedgerCommit>
 preview(input:PqH2LedgerPreview):Promise<PqH2LedgerPreviewResult>
 commit(input:PqH2LedgerCommit):Promise<PqH2LedgerResult>
 close():Promise<void>
}

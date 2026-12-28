#!/usr/bin/env python3
"""Bounded local operator relay, no listener, signing keys or network endpoint.
Validator validates admission and consensus; independent observer validates each
record before any bytes are made available to the P2P node."""
import json, os, pwd, re, stat, subprocess, tempfile, time, urllib.request
from pathlib import Path
BASE=Path('/opt/leofcoin-h3-rc2/public')
V=Path('/var/lib/leofcoin-h3')
O=Path('/var/lib/leofcoin-h3-observer')
P=Path('/var/lib/leofcoin-h3-peer/inbox')
R=Path('/var/lib/leofcoin-h3-relay')
VP=pwd.getpwnam('leofcoin-h3'); OP=pwd.getpwnam('leofcoin-h3-observer'); PP=pwd.getpwnam('leofcoin-h3-peer')
UNIT='leofcoin-h3-validator@h3-a.service'
CHAIN=json.loads((BASE/'pins.json').read_text())['chainId']
MAX_RECORD=2*1024*1024
TX=re.compile(r'tx-[a-f0-9]{128}\.bin\Z')
def read(path,uid,limit):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    try:
        s=os.fstat(fd)
        if not stat.S_ISREG(s.st_mode) or s.st_uid!=uid or not 1<=s.st_size<=limit: raise ValueError('bad bounded file')
        with os.fdopen(os.dup(fd),'rb') as f: b=f.read(limit+1)
        if len(b)!=s.st_size: raise ValueError('file changed')
        return b
    finally: os.close(fd)
def atomic(path,b,uid=0,gid=0,mode=0o600):
    fd,tmp=tempfile.mkstemp(dir=path.parent,prefix='.relay-')
    try:
        with os.fdopen(fd,'wb') as f:
            os.fchmod(f.fileno(),mode);os.fchown(f.fileno(),uid,gid);f.write(b);f.flush();os.fsync(f.fileno())
        os.replace(tmp,path)
        d=os.open(path.parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try: os.fsync(d)
        finally: os.close(d)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)
def fifo(path,uid,cmd):
    fd=os.open(path,os.O_WRONLY|os.O_NONBLOCK|os.O_NOFOLLOW)
    try:
        s=os.fstat(fd)
        if not stat.S_ISFIFO(s.st_mode) or s.st_uid!=uid: raise ValueError('bad control FIFO')
        b=(cmd+'\n').encode()
        if len(b)>512 or os.write(fd,b)!=len(b): raise ValueError('incomplete control command')
    finally: os.close(fd)
def events(start):
    result=subprocess.run(['/usr/bin/journalctl','-u',UNIT,'--since','@'+str(start-1),'--no-pager','-o','json','-n','80'],capture_output=True,check=True,timeout=3,text=True)
    for line in result.stdout.splitlines():
        try:
            item=json.loads(line)
            if int(item['__REALTIME_TIMESTAMP'])>=start*1000000: yield json.loads(item['MESSAGE'])
        except (ValueError,TypeError,KeyError): continue
def command(cmd,types):
    start=time.time()
    fifo(V/'control/h3-a',VP.pw_uid,cmd)
    for _ in range(12):
        time.sleep(.25)
        for e in events(start):
            if isinstance(e,dict) and e.get('type') in types:return e
    raise TimeoutError('no bounded validator acknowledgement')
def observer(path,limit):
    with urllib.request.urlopen('http://127.0.0.1:19105'+path,timeout=4) as f:
        b=f.read(limit+1)
    if not 1<=len(b)<=limit: raise ValueError('observer response exceeds bound')
    return b
def tip():
    s=json.loads(observer('/status',8192))
    if s.get('chainId')!=CHAIN: raise ValueError('observer chain mismatch')
    n=int(s['tip']['index'])
    if not 0<=n<1024: raise ValueError('observer height limit')
    return n
def publish(index):
    path=BASE/'records'/f'block-{index:04}.bin'
    b=observer('/record/'+str(index),MAX_RECORD)
    if path.exists():
        if read(path,0,MAX_RECORD)!=b: raise ValueError('public record conflict')
    else:
        if sum(x.stat().st_size for x in path.parent.glob('block-*.bin'))+len(b)>64*1024*1024: raise ValueError('research replica capacity')
        atomic(path,b,mode=0o644)
    return b
def sync():
    n=tip()
    status=command('status',{'status'})
    if status.get('peerId')!='h3-a' or status.get('fatal') is not None: raise ValueError('validator unhealthy')
    v=int(status['tip']['index'])
    if not n<=v<1024: raise ValueError('validator/observer height mismatch')
    # Recover exact independently certified records after any relay interruption.
    for i in range(max(0,n-8),n+1):
        path=BASE/'records'/f'block-{i:04}.bin'
        if not path.exists(): publish(i)
    for i in range(n+1,min(v,n+8)+1):
        name=f'block-{i:04}.bin'; src=V/'exports'/name
        if not src.exists(): command(f'export {i} {V}/exports',{'exported','command-error'})
        b=read(src,VP.pw_uid,MAX_RECORD); dst=O/'import'/name
        atomic(dst,b,OP.pw_uid,OP.pw_gid)
        fifo(O/'control/observer',OP.pw_uid,'ingest '+str(dst))
        for _ in range(12):
            time.sleep(.25)
            if tip()>=i: break
        else: raise TimeoutError('observer did not independently certify')
        if publish(i)!=b: raise ValueError('observer exported different bytes')
        print('Independently certified and published block',i,flush=True)
    return tip()
def main():
    height=sync()
    if height>=1023: return
    pending=R/'pending.json'
    if pending.exists():
        info=json.loads(read(pending,0,4096)); name=info['name']
        if not TX.fullmatch(name): raise ValueError('bad pending state')
        dest=V/'peer-admission'/name; b=read(dest,VP.pw_uid,16384)
        # Exact signed binary is contained in the observer-certified record only
        # after ledger verification; do not treat a transport ACK as finality.
        for i in range(max(0,int(info['height'])+1),height+1):
            if b in read(BASE/'records'/f'block-{i:04}.bin',0,MAX_RECORD):
                print('Confirmed',name,'in independently certified block',i,flush=True)
                dest.unlink(missing_ok=True);pending.unlink();return
        if time.time()-info['at']<180: return
        print('Not finalized within relay window; client must check chain before resubmitting',name,flush=True)
        dest.unlink(missing_ok=True);pending.unlink()
        return
    files=[p for p in P.iterdir() if TX.fullmatch(p.name) and not p.is_symlink()]
    files.sort(key=lambda p:p.stat().st_mtime)
    for src in files[:1]:
        if time.time()-src.stat().st_mtime<2: return
        b=read(src,PP.pw_uid,16384); dest=V/'peer-admission'/src.name
        atomic(dest,b,VP.pw_uid,VP.pw_gid)
        # Persistence precedes admission. No secrets or attacker-chosen commands.
        atomic(pending,json.dumps({'name':src.name,'height':height,'at':time.time()}).encode())
        src.unlink()
        event=command('submit '+str(dest),{'admitted','command-error'})
        if event.get('type')=='admitted' and event.get('id','').endswith(src.name[3:-4]):
            print('Admitted, awaiting independently certified block',src.name,flush=True)
        elif event.get('type')=='command-error':
            print('Validator rejected',src.name,flush=True);dest.unlink(missing_ok=True);pending.unlink()
        else: raise ValueError('unexpected validator admission response')
if __name__=='__main__':main()

// Rolling one-second byte allowance for long note states. Waiting yields the
// event loop so control requests can run. Isolated tests may inject a clock.
const p=require('./primitives');
class NoteSchedule {
 constructor({now=Date.now,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){this.now=now;this.wait=wait;this.recent=[];}
 async take(bytes,guard=()=>{}){
  p.uint(bytes,262144);
  for(;;){
   await guard();const now=this.now();this.recent=this.recent.filter(item=>now-item.at<1000);
   if(this.recent.reduce((n,item)=>n+item.bytes,0)+bytes<=262144){this.recent.push({at:now,bytes});return;}
   await this.wait(Math.max(1,this.recent[0].at+1000-now));
  }
 }
}
module.exports={NoteSchedule};

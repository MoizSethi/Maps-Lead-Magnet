let STATE={status:'idle',message:'Ready',found:0,scraped:0,failed:0,rows:[],stopped:false,activeTabId:null};
const save=async()=>{await chrome.storage.local.set({mapsScraperState:STATE}); try{chrome.runtime.sendMessage({type:'STATE_UPDATE',state:STATE});}catch{}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

chrome.runtime.onInstalled.addListener(async()=>{const s=await chrome.storage.local.get('mapsScraperState'); if(s.mapsScraperState) STATE=s.mapsScraperState;});
chrome.runtime.onMessage.addListener((msg,sender,sendResponse)=>{
  (async()=>{
    if(msg.type==='GET_STATE'){const s=await chrome.storage.local.get('mapsScraperState'); if(s.mapsScraperState) STATE=s.mapsScraperState; sendResponse(STATE);return;}
    if(msg.type==='OPEN_SEARCH'){const url='https://www.google.com/maps/search/'+encodeURIComponent(msg.query); const tab=await chrome.tabs.create({url,active:true}); STATE.activeTabId=tab.id; STATE.message='Google Maps search opened.'; await save(); sendResponse(STATE);return;}
    if(msg.type==='STOP_SCRAPE'){STATE.stopped=true;STATE.status='stopped';STATE.message='Stopped by user.';await save();sendResponse(STATE);return;}
    if(msg.type==='START_SCRAPE'){STATE={...STATE,status:'running',message:'Collecting Google Maps results...',found:0,scraped:0,failed:0,rows:[],stopped:false};await save();sendResponse(STATE);runJob(msg).catch(async e=>{STATE.status='error';STATE.message=e.message||String(e);await save();});return;}
  })(); return true;
});

async function runJob({maxResults=50,delayMs=1800}){
  let tabId=STATE.activeTabId;
  if(!tabId){const [tab]=await chrome.tabs.query({active:true,currentWindow:true});tabId=tab?.id;}
  if(!tabId) throw new Error('Open a Google Maps search first.');
  const links=await collectMapLinks(tabId,maxResults);
  STATE.found=links.length;STATE.message=`Found ${links.length} businesses. Analyzing profiles...`;await save();
  for(let i=0;i<links.length;i++){
    if(STATE.stopped) return;
    try{
      const row=await scrapePlaceInTab(links[i],delayMs);
      if(row){STATE.rows.push(row);STATE.scraped++;}
      else STATE.failed++;
    }catch(e){STATE.failed++;}
    STATE.message=`Analyzed ${i+1} of ${links.length}`;await save();
    await sleep(Math.max(800,delayMs));
  }
  STATE.status='done';STATE.message=`Completed. ${STATE.scraped} profiles analyzed.`;await save();
}

async function collectMapLinks(tabId,maxResults){
  const [{result}]=await chrome.scripting.executeScript({target:{tabId},func:async(max)=>{
    const sleep=ms=>new Promise(r=>setTimeout(r,ms)); const found=new Set();
    let feed=document.querySelector('div[role="feed"]')||document.scrollingElement;
    let stable=0,last=0;
    for(let n=0;n<80 && found.size<max;n++){
      document.querySelectorAll('a[href*="/maps/place/"]').forEach(a=>{if(a.href)found.add(a.href.split('&')[0]);});
      if(found.size===last)stable++;else stable=0; last=found.size;
      if(stable>8)break;
      if(feed){feed.scrollTop=feed.scrollHeight;feed.dispatchEvent(new Event('scroll',{bubbles:true}));}
      window.scrollTo(0,document.body.scrollHeight); await sleep(900);
    }
    return [...found].slice(0,max);
  },args:[maxResults]});
  return result||[];
}

async function scrapePlaceInTab(url,delayMs){
  const tab=await chrome.tabs.create({url,active:false});
  try{
    await waitForTab(tab.id,15000); await sleep(Math.max(1200,delayMs));
    const [{result:base}]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:extractPlace});
    if(!base?.name) return null;
    const intel=await analyzeWebsite(base.website);
    const score=scoreOpportunity(base,intel);
    return formatRow(base,intel,score);
  } finally {try{await chrome.tabs.remove(tab.id);}catch{}}
}

function waitForTab(tabId,timeout){return new Promise((resolve,reject)=>{let done=false;const timer=setTimeout(()=>{if(!done){done=true;chrome.tabs.onUpdated.removeListener(fn);resolve();}},timeout);const fn=(id,info)=>{if(id===tabId&&info.status==='complete'&&!done){done=true;clearTimeout(timer);chrome.tabs.onUpdated.removeListener(fn);resolve();}};chrome.tabs.onUpdated.addListener(fn);});}

function extractPlace(){
  const text=(sel)=>document.querySelector(sel)?.textContent?.trim()||'';
  const name=text('h1.DUwDvf')||text('h1');

  const normalizeNumber=(v)=>String(v||'').replace(/[^0-9]/g,'');
  const parseReviewText=(v)=>{
    const raw=String(v||'').replace(/\u00a0/g,' ').trim();
    const patterns=[
      /([\d,.]+)\s+reviews?/i,
      /([\d,.]+)\s+Google reviews?/i,
      /reviews?[:\s]+([\d,.]+)/i,
      /^\(?([\d,]{1,12})\)?$/
    ];
    for(const re of patterns){const m=raw.match(re);if(m){const n=normalizeNumber(m[1]);if(n)return n;}}
    return '';
  };

  let rating='';
  const ratingCandidates=[
    document.querySelector('div.F7nice span[aria-hidden="true"]')?.textContent,
    document.querySelector('[role="img"][aria-label*="stars"]')?.getAttribute('aria-label'),
    document.querySelector('[aria-label*="star"]')?.getAttribute('aria-label')
  ].filter(Boolean);
  for(const v of ratingCandidates){const m=String(v).match(/([0-5](?:\.\d)?)/);if(m){rating=m[1];break;}}

  let reviews='';
  const reviewSelectors=[
    'button[jsaction*="reviewChart"]',
    'button[aria-label*="review"]',
    'span[aria-label*="review"]',
    'div.F7nice button',
    'div.F7nice span'
  ];
  for(const sel of reviewSelectors){
    for(const el of document.querySelectorAll(sel)){
      const candidates=[el.getAttribute('aria-label'),el.textContent,el.getAttribute('data-tooltip')];
      for(const c of candidates){const n=parseReviewText(c);if(n && n!==normalizeNumber(rating)){reviews=n;break;}}
      if(reviews)break;
    }
    if(reviews)break;
  }
  if(!reviews){
    const scope=document.querySelector('div.F7nice')||document.body;
    const m=(scope.innerText||'').match(/([\d,.]+)\s+reviews?/i);
    if(m)reviews=normalizeNumber(m[1]);
  }

  let address='',phone='',website='';
  document.querySelectorAll('button[data-item-id],a[data-item-id]').forEach(el=>{
    const id=el.getAttribute('data-item-id')||'';
    const label=el.getAttribute('aria-label')||'';
    if(id.startsWith('address')) address=label.replace(/^Address:\s*/i,'');
    if(id.startsWith('phone:tel:')) phone=id.replace('phone:tel:','');
    if(id==='authority') website=el.href||'';
  });
  if(!website){const w=document.querySelector('a[data-item-id="authority"]');website=w?.href||'';}
  const category=document.querySelector('button[jsaction*="category"]')?.textContent?.trim()||document.querySelector('.DkEaL')?.textContent?.trim()||'';
  const mapsUrl=location.href;
  return {name,address,phone,website,rating,reviews,category,mapsUrl};
}

async function fetchText(url){try{const c=new AbortController();const t=setTimeout(()=>c.abort(),8000);const r=await fetch(url,{redirect:'follow',signal:c.signal,headers:{'Accept':'text/html,application/xhtml+xml'}});clearTimeout(t);if(!r.ok)return null;const ct=r.headers.get('content-type')||'';if(!ct.includes('text/html'))return null;return {html:await r.text(),finalUrl:r.url,status:r.status};}catch{return null;}}
function stripHtml(html){return html.replace(/<script[\s\S]*?<\/script>/gi,' ').replace(/<style[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/gi,'&').replace(/\s+/g,' ').trim();}
function absolute(base,href){try{return new URL(href,base).href}catch{return ''}}
function getLinks(html,base){const out=[];const re=/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;let m;while((m=re.exec(html))){out.push({href:absolute(base,m[1]),label:stripHtml(m[2]).slice(0,120)});}return out;}
function extractJsonLdPeople(html,sourceUrl=''){
  const people=[];
  const re=/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while((m=re.exec(html))){
    try{
      const parsed=JSON.parse(m[1].trim());
      const stack=Array.isArray(parsed)?[...parsed]:[parsed];
      while(stack.length){
        const obj=stack.pop();
        if(!obj||typeof obj!=='object')continue;
        if(Array.isArray(obj)){stack.push(...obj);continue;}
        for(const key of ['founder','employee','member','author']){
          const v=obj[key];
          const vals=Array.isArray(v)?v:[v];
          for(const item of vals){
            const n=typeof item==='string'?item:item?.name;
            if(n)people.push({name:String(n).trim(),role:key==='founder'?'Founder':(key==='employee'?'Employee':(key==='member'?'Member':'Author')),confidence:key==='founder'?'Verified':'Probable',sourceType:'Website JSON-LD',sourceUrl,evidence:`JSON-LD ${key}: ${String(n).trim()}`});
          }
        }
        Object.values(obj).forEach(v=>{if(v&&typeof v==='object')stack.push(v);});
      }
    }catch{}
  }
  return people;
}
function cleanPersonName(n){
  return String(n||'').replace(/\s+/g,' ').replace(/^[^A-Za-z]+|[^A-Za-z.' -]+$/g,'').trim();
}
function detectOwner(text,html='',sourceUrl=''){
 const bad=/^(Our Team|About Us|Contact Us|Learn More|Read More|United States|Meet The Team|The Owner|Owner|Home|Services)$/i;
 const normalizeRole=r=>String(r||'').replace(/Co[- ]?Founder/i,'Co-Founder').replace(/Managing Member/i,'Managing Member').trim();
 const jsonPeople=extractJsonLdPeople(html,sourceUrl);
 for(const p of jsonPeople){const n=cleanPersonName(p.name);if(n&&n.split(' ').length<=4&&!bad.test(n))return {...p,name:n};}
 const patterns=[
  {re:/(?:founded|owned|run|operated|created|started|established)\s+(?:and\s+operated\s+)?(?:by\s+)?([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})/g,role:'Owner/Founder',confidence:'Probable'},
  {re:/([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})\s*[,\-–|]\s*(Founder|Co-Founder|Owner|CEO|President|Managing Member|Proprietor)/g,roleFrom:2,confidence:'Verified'},
  {re:/(Founder|Co-Founder|Owner|CEO|President|Managing Member|Proprietor)\s*[:\-–]\s*([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})/g,nameFrom:2,roleFrom:1,confidence:'Verified'},
  {re:/(?:Hi|Hello),?\s+(?:I am|I'm)\s+([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})[^.]{0,100}\b(owner|founder|CEO|president|run|operate)\b/gi,nameFrom:1,roleFrom:2,confidence:'Probable'}
 ];
 for(const cfg of patterns){let m;while((m=cfg.re.exec(text))){const ni=cfg.nameFrom||1;const n=cleanPersonName(m[ni]);if(n.length>2&&!bad.test(n)){let role=cfg.role||normalizeRole(m[cfg.roleFrom||0]);if(/run|operate/i.test(role))role='Operator';return {name:n,role:role||'Decision Maker',confidence:cfg.confidence,sourceType:'Website Content',sourceUrl,evidence:m[0].slice(0,240)};}}}
 const titlePattern=/([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})[^\n|]{0,35}\b(Owner|Founder|CEO|President)\b/g;
 let m;while((m=titlePattern.exec(text))){const n=cleanPersonName(m[1]);if(n&&!bad.test(n))return {name:n,role:normalizeRole(m[2]),confidence:'Possible',sourceType:'Website Content',sourceUrl,evidence:m[0].slice(0,240)};}
 return {name:'',role:'',confidence:'Unknown',sourceType:'',sourceUrl:'',evidence:''};
}
function socialLinksFrom(links){
 const out={facebook:'',instagram:'',linkedin:'',tiktok:'',youtube:''};
 for(const l of links){const u=l.href||'';if(!out.facebook&&/facebook\.com/i.test(u))out.facebook=u;else if(!out.instagram&&/instagram\.com/i.test(u))out.instagram=u;else if(!out.linkedin&&/linkedin\.com/i.test(u))out.linkedin=u;else if(!out.tiktok&&/tiktok\.com/i.test(u))out.tiktok=u;else if(!out.youtube&&/youtube\.com/i.test(u))out.youtube=u;}
 return out;
}
async function analyzeWebsite(website){
 const empty={reachable:false,https:false,mobile:false,contactForm:false,booking:false,quote:false,social:false,about:false,owner:'',ownerRole:'',ownerConfidence:'Unknown',ownerSourceType:'',ownerSourceUrl:'',ownerEvidence:'',facebook:'',instagram:'',linkedin:'',tiktok:'',youtube:'',qualityScore:0,issues:'No website found'};
 if(!website)return empty;
 const main=await fetchText(website);if(!main)return {...empty,issues:'Website URL exists but could not be loaded'};
 const html=main.html,text=stripHtml(html).slice(0,220000),lower=(html+' '+text).toLowerCase(),links=getLinks(html,main.finalUrl);
 const socialSet=socialLinksFrom(links);
 const internal=links.filter(x=>{try{return new URL(x.href).hostname===new URL(main.finalUrl).hostname}catch{return false}});
 const aboutLinks=internal.filter(x=>/about|team|our-story|who-we-are|meet-the|company|founder|owner/i.test(x.href+' '+x.label)).slice(0,6);
 let owner=detectOwner(text,html,main.finalUrl);
 for(const l of aboutLinks){
   if(owner.name&&owner.confidence==='Verified')break;
   const p=await fetchText(l.href);
   if(p){const candidate=detectOwner(stripHtml(p.html).slice(0,180000),p.html,p.finalUrl||l.href);if(candidate.name){
     const rank={Unknown:0,Possible:1,Probable:2,Verified:3}; if((rank[candidate.confidence]||0)>(rank[owner.confidence]||0))owner=candidate;
   }}
 }
 const contactForm=/<form[\s\S]{0,15000}?(contact|message|name|email|phone|submit)/i.test(html);
 const booking=/book now|schedule now|schedule (?:an )?appointment|appointment|reserve now|online booking|book online/i.test(lower);
 const quote=/get (?:a |your )?quote|request (?:a )?quote|free estimate|request estimate|instant estimate|estimate now|free quote/i.test(lower);
 const mobile=/<meta[^>]+name=["']viewport["']/i.test(html);
 const social=Object.values(socialSet).some(Boolean);
 const https=main.finalUrl.startsWith('https://');
 const about=aboutLinks.length>0;
 const hasTitle=/<title[^>]*>[^<]{8,}<\/title>/i.test(html);
 const hasH1=/<h1[^>]*>[\s\S]{2,200}<\/h1>/i.test(html);
 const telLink=/href=["']tel:/i.test(html);
 const emailLink=/href=["']mailto:/i.test(html);
 const pageCount=new Set(internal.map(x=>{try{return new URL(x.href).pathname}catch{return ''}}).filter(Boolean)).size;
 let q=0;if(https)q+=1;if(mobile)q+=2;if(hasTitle)q+=1;if(hasH1)q+=1;if(contactForm)q+=1;if(booking||quote)q+=2;if(telLink||emailLink)q+=1;if(about)q+=1;if(pageCount>=4)q+=1;q=Math.min(10,q);
 const issues=[];if(!mobile)issues.push('missing mobile viewport');if(!contactForm)issues.push('no obvious contact form');if(!booking&&!quote)issues.push('no obvious booking/quote CTA');if(!about)issues.push('weak/no About page');if(!https)issues.push('not HTTPS');if(!hasTitle)issues.push('weak/missing page title');if(!hasH1)issues.push('no obvious H1');if(!telLink&&!emailLink)issues.push('no clickable phone/email link detected');if(pageCount<3)issues.push('very small website footprint');
 return {reachable:true,https,mobile,contactForm,booking,quote,social,about,owner:owner.name,ownerRole:owner.role,ownerConfidence:owner.confidence,ownerSourceType:owner.sourceType,ownerSourceUrl:owner.sourceUrl,ownerEvidence:owner.evidence,...socialSet,qualityScore:q,issues:issues.join('; ')||'No major basic issue detected'};
}
function scoreOpportunity(base,intel){
 let s=0;const reasons=[];
 const reviews=Number(String(base.reviews||'0').replace(/[^\d]/g,''))||0;
 const rating=Number(base.rating)||0;
 if(!base.website){s+=4;reasons.push('No website');}
 else if(!intel.reachable){s+=3;reasons.push('Website not reachable');}
 else if(intel.qualityScore<=4){s+=3;reasons.push('Very weak website');}
 else if(intel.qualityScore<=6){s+=2;reasons.push('Weak website');}
 if(base.website&&intel.reachable&&!intel.booking&&!intel.quote){s+=2;reasons.push('No booking/quote CTA');}
 if(reviews>=100){s+=2;reasons.push('100+ reviews');}
 else if(reviews>=30){s+=1;reasons.push('30+ reviews');}
 if(rating>=4.5&&reviews>=10){s+=1;reasons.push('Strong rating with review proof');}
 if(intel.social){s+=1;reasons.push('Social links present');}
 if(intel.owner){s+=1;reasons.push('Decision-maker clue found');}
 if(base.phone){s+=1;reasons.push('Phone available');}
 if(reviews===0)reasons.push('Review count unavailable — no review points awarded');
 return {score:Math.min(12,s),reasons};
}
function formatRow(b,i,s){
 let offer='Website / lead conversion audit';if(!b.website)offer='$500 starter lead-generation website';else if(!i.booking&&!i.quote)offer='$500 booking / quote funnel upgrade';else if(i.qualityScore<=5)offer='$500 website conversion redesign';
 const first=i.owner?i.owner.split(' ')[0]:'';
 const opener=first?`Hey ${first}, this is Moiz. I came across ${b.name} while researching businesses in your area. I looked through your online setup before calling and noticed a specific opportunity around ${!b.website?'your missing website':(!i.booking&&!i.quote?'how visitors turn into quote requests':'the website experience')}. That's actually why I called.`:`Hi, quick question — are you the person who handles the website and marketing for ${b.name}? I looked through the business online before calling and noticed a specific opportunity I wanted to run by you.`;
 return {'Business Name':b.name,'Category':b.category,'Address':b.address,'Phone Number':b.phone,'Business Website':b.website,'Google Maps URL':b.mapsUrl,'Total Rating':b.rating,'Total Reviews':b.reviews,'Owner / Decision Maker':i.owner,'Owner Role':i.ownerRole,'Owner Confidence':i.ownerConfidence,'Owner Source Type':i.ownerSourceType,'Owner Source URL':i.ownerSourceUrl,'Owner Evidence':i.ownerEvidence,'Facebook':i.facebook,'Instagram':i.instagram,'LinkedIn':i.linkedin,'TikTok':i.tiktok,'YouTube':i.youtube,'Website Reachable':i.reachable?'Yes':'No','Website Quality Score (0-10)':i.qualityScore,'HTTPS':i.https?'Yes':'No','Mobile Viewport':i.mobile?'Yes':'No','Contact Form':i.contactForm?'Yes':'No','Booking CTA':i.booking?'Yes':'No','Quote CTA':i.quote?'Yes':'No','Social Links':i.social?'Yes':'No','About/Team Page':i.about?'Yes':'No','Website Issues':i.issues,'Opportunity Score':s.score,'Opportunity Reasons':s.reasons.join('; '),'Recommended $500 Offer':offer,'Personalized Call Opener':opener};
}

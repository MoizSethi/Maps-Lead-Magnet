let currentState={rows:[],status:'idle'};
const $=id=>document.getElementById(id);
function render(s){currentState=s||currentState;$('message').textContent=s.message||'Ready';$('found').textContent=s.found||0;$('scraped').textContent=s.scraped||0;$('failed').textContent=s.failed||0;const running=s.status==='running';$('start').disabled=running;$('stop').classList.toggle('hidden',!running);updateDownload();}
function filteredRows(){const min=Number($('minScore').value||0);return (currentState.rows||[]).filter(r=>Number(r['Opportunity Score']||0)>=min);}
function updateDownload(){const n=filteredRows().length;$('download').disabled=!n;$('download').textContent=`Download CSV (${n})`;}
function esc(v){return `"${String(v??'').replaceAll('"','""')}"`;}
function downloadCSV(){const rows=filteredRows();if(!rows.length)return;const headers=Object.keys(rows[0]);const csv=[headers.map(esc).join(','),...rows.map(r=>headers.map(h=>esc(r[h])).join(','))].join('\r\n');const url='data:text/csv;charset=utf-8,'+encodeURIComponent('\ufeff'+csv);chrome.downloads.download({url,filename:`maps-qualified-leads-${new Date().toISOString().slice(0,10)}.csv`,saveAs:true});}
$('openSearch').onclick=()=>chrome.runtime.sendMessage({type:'OPEN_SEARCH',query:`${$('businessType').value.trim()} in ${$('location').value.trim()}`},render);
$('start').onclick=()=>chrome.runtime.sendMessage({type:'START_SCRAPE',maxResults:Number($('maxResults').value),delayMs:Number($('delayMs').value)},render);
$('stop').onclick=()=>chrome.runtime.sendMessage({type:'STOP_SCRAPE'},render);
$('download').onclick=downloadCSV;$('minScore').oninput=updateDownload;
chrome.runtime.onMessage.addListener(msg=>{if(msg?.type==='STATE_UPDATE')render(msg.state)});
chrome.runtime.sendMessage({type:'GET_STATE'},render);

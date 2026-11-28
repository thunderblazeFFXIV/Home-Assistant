/**
 * Shopping Hub Submodule — Multi-Store Order Extractor & Sync Bookmarklet (shop-extractors.js) v1
 *
 * Role in UnifiedShoppingHub:
 *   Lazy-loaded on demand by `unified-shopping-hub.js` via `HubCore.loadScriptOnce` when
 *   opening the Settings -> Import History tab or building the 1-click bookmarklet URL.
 *   Exposes two self-contained client payloads on `window.HubShoppingExtractors`:
 *     1. `WALMART_EXTRACTOR_SCRIPT` — standalone DevTools Console fallback script.
 *     2. `WALMART_BOOKMARKLET_TEMPLATE` — multi-store bookmarklet source compiled by the
 *        host card into a `javascript:` URI with `__HA_ORIGIN__` substituted at runtime.
 *
 * Maintenance note:
 *   Both payloads live inside `String.raw` template literals. Keep documentation outside
 *   the template literals — `WALMART_BOOKMARKLET_TEMPLATE` is collapsed onto a single line
 *   into a `javascript:` bookmarklet URL, where `//` comments would break execution.
 */
(() => {
  // Idempotent load guard so hot-reloads only overwrite when VER increases.
  const VER = 1;
  if ((window.__hubShopExtractorsVer || 0) >= VER && window.HubShoppingExtractors) return;
  window.__hubShopExtractorsVer = VER;

// =============================================================================
// Standalone F12 DevTools Console Extractor (Walmart Orders & My Items)
// =============================================================================
/*
 * Executed manually by the user in DevTools while signed in to walmart.com/orders
 * (or /my-items). Pipeline:
 *   1. Collects order IDs from DOM links, Next.js `__NEXT_DATA__`, React fiber props,
 *      and visible order numbers, clicking pagination controls up to MAX_PAGES/MAX_ORDERS.
 *   2. Fetches each `/orders/<id>` page with credentials, parses item payloads from
 *      `__NEXT_DATA__`, and falls back to DOM price/usItemId scraping when needed.
 *   3. Deduplicates across orders (keeping the lowest positive unit price per item) and
 *      optionally enriches each `usItemId` via `/ip/<usItemId>` for department path,
 *      UPC, brand, ingredients, allergens, and dietary claims.
 *   4. Triggers a `walmart_history.json` download, copies JSON to clipboard when allowed,
 *      and stores the output on `window.__wmOut` for manual `copy()` fallback.
 */
const WALMART_EXTRACTOR_SCRIPT = String.raw`(async()=>{
  const MAX_PAGES=10,MAX_ORDERS=100,ENRICH_DETAILS=true;
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  const norm=s=>String(s||'').toLowerCase().replace(/[^a-z0-9\s]/g,' ').replace(/\s+/g,' ').trim();
  const stripHtml=s=>String(s||'').replace(/<[^>]+>/g,' ').replace(/&amp;/gi,'&').replace(/&nbsp;/gi,' ').replace(/\s+/g,' ').trim();
  const parsePrice=(v,d=0)=>{
    if(v==null||d>4)return 0;
    if(typeof v==='number'&&Number.isFinite(v)&&v>0&&v<2000)return Math.round(v*100)/100;
    if(typeof v==='string'){
      const m=v.match(/\$?\s*(\d{1,3}(?:,\d{3})*\.\d{2})/);
      return m?parseFloat(m[1].replace(/,/g,'')):0;
    }
    if(Array.isArray(v))return v.length?parsePrice(v[0],d+1):0;
    if(typeof v==='object'){
      for(const k of ['value','price','amount','displayValue','priceString','displayPrice','finalPrice','currentPrice','unitPrice','itemPrice','linePrice']){
        if(v[k]!=null){const p=parsePrice(v[k],d+1);if(p>0)return p;}
      }
    }
    return 0;
  };
  const KNOWN_BRANDS=['Great Value','Marketside','Mainstays','Equate',"Parent's Choice",'Wonder Nation','Thyme & Table','Better Homes & Gardens',"Member's Mark",'Way To Celebrate','Freshness Guaranteed','Kleenex','Poland Spring','Snapple','Capri Sun','Clorox','SPAM','Pillsbury','McCormick','Ocean Spray','Gatorade','Slim Jim',"Sweet Baby Ray's",'HALLS','Cetaphil','Quilted Northern','Pledge','OxiClean','Sterilite','simplehuman','Waterpik','Milk Bone','Country Time','Duck Brand','Handi-Foil','Nespresso','On The Border','Pioneer','Google',"I Can't Believe It's Not Butter!",'Kraft','Heinz',"Kellogg's",'General Mills','Nabisco',"Lay's",'Doritos','Tostitos','Pepsi','Coca-Cola','Chobani','Tyson','Perdue','Barilla',"Campbell's",'Tide','Bounty','Charmin','Dawn','Lysol','Cascade','Hefty','Ziploc','Glad','Reynolds','Nestle',"Hershey's",'Quaker','Cheerios','Goldfish','Oreo','Ritz','Yoplait','Dannon','Sargento','Tillamook','Cabot',"Land O'Lakes","Hellmann's",'Hidden Valley','Prego',"Rao's",'Nature Valley','KIND','Clif',"Annie's","Amy's",'Birds Eye',"Stouffer's",'DiGiorno',"Totino's",'Eggo','Breyers',"Ben & Jerry's",'Tropicana','Simply','Minute Maid','Fairlife','Silk','Almond Breeze','Oatly','Starbucks','Folgers',"Dunkin'",'Lipton','Colgate','Crest','Oral-B','Dove','CeraVe','Neutrogena','Aveeno','Pantene','Old Spice','Degree','Secret','Gillette','Huggies','Pampers','Purina','Pedigree','Blue Buffalo','Tidy Cats','Arm & Hammer','Febreze','Swiffer','Mr. Clean','Scrub Daddy','Windex','Finish','Gain','Downy','Bounce','Scott','Cottonelle','Viva','Dixie','Solo','Chinet','Energizer','Duracell'];
  const inferBrand=name=>{
    const clean=String(name||'').replace(/^\(\d+\s*pack\)\s*/i,'').replace(/[®™]/g,'').replace(/’/g,"'").trim();
    const lc=clean.toLowerCase();
    for(const b of KNOWN_BRANDS){
      const bl=b.toLowerCase();
      if(lc.startsWith(bl+' ')||lc.startsWith(bl+',')||lc.startsWith(bl+'-')||lc===bl)return b;
    }
    const byM=clean.match(/\bby\s+([A-Z][A-Za-z0-9'&\-\s]{1,26})$/);
    if(byM)return byM[1].trim();
    return '';
  };
  const CLAIM_RULES=[
    ['Gluten-Free',/\bgluten[-\s]*free\b/i],
    ['Organic',/\b(?:usda\s+)?organic\b/i],
    ['No Salt Added',/\bno\s+salt\s+added\b|\bwithout\s+added\s+salt\b|\bunsalted\b/i],
    ['Low Sodium',/\blow[-\s]*sodium\b/i],
    ['Sugar-Free',/\bsugar[-\s]*free\b|\bzero\s+sugar\b/i],
    ['No Sugar Added',/\bno\s+(?:sugar\s+added|added\s+sugar)\b|\bunsweetened\b/i],
    ['Dairy-Free',/\bdairy[-\s]*free\b|\bnon[-\s]*dairy\b/i],
    ['Lactose-Free',/\blactose[-\s]*free\b/i],
    ['Nut-Free',/\b(?:tree\s+)?nut[-\s]*free\b/i],
    ['Peanut-Free',/\bpeanut[-\s]*free\b/i],
    ['Soy-Free',/\bsoy[-\s]*free\b/i],
    ['Non-GMO',/\bnon[-\s]*gmo\b/i],
    ['High Protein',/\bhigh[-\s]*protein\b|\bgood\s+source\s+of\s+protein\b/i],
    ['Whole Grain',/\bwhole[-\s]*grain\b|\b100%\s+whole\s+wheat\b/i],
    ['Keto',/\bketo(?:[-\s]*(?:friendly|certified))?\b/i],
    ['Vegan',/\bvegan\b/i],
    ['Vegetarian',/\bvegetarian\b/i],
    ['Kosher',/\bkosher\b/i],
    ['Fat-Free',/\bfat[-\s]*free\b|\b0g?\s+fat\b/i],
    ['Low Fat',/\blow[-\s]*fat\b/i],
    ['Reduced Fat',/\breduced[-\s]*fat\b|\blight\s+fat\b/i],
    ['No Artificial Flavors',/\bno\s+artificial\s+flavou?rs?\b|\bno\s+artificial\b[^.]{0,45}\bflavou?rs?\b/i],
    ['No Artificial Colors/Dyes',/\bno\s+artificial\s+(?:colou?rs?|dyes?)\b|\bno\s+synthetic\s+(?:colou?rs?|dyes?)\b|\bno\s+artificial\b[^.]{0,45}\b(?:colou?rs?|dyes?)\b/i],
    ['No Preservatives',/\bno\s+(?:artificial\s+|added\s+)?preservatives?\b|\bno\s+artificial\b[^.]{0,55}\bpreservatives?\b/i],
    ['No High Fructose Corn Syrup',/\bno\s+(?:high\s+fructose\s+corn\s+syrup|hfcs)\b/i],
    ['Cage-Free',/\bcage[-\s]*free\b/i],
    ['Pasture-Raised',/\bpasture[-\s]*raised\b/i],
    ['Grass-Fed',/\bgrass[-\s]*fed\b/i],
    ['Wild-Caught',/\bwild[-\s]*caught\b/i]
  ];
  const extractClaims=(text,specPairs)=>{
    const cleanTxt=String(text||'').replace(/\b(?:non[-\s]*organic|not\s+organic)\b/gi,' ');
    const out=[];
    const seen=new Set();
    const addClaim=c=>{
      const v=String(c||'').trim();
      if(!v||v.length>42)return;
      const k=v.toLowerCase();
      if(!seen.has(k)){seen.add(k);out.push(v);}
    };
    for(const [label,re] of CLAIM_RULES){if(re.test(cleanTxt))addClaim(label);}
    for(const sp of (specPairs||[])){
      if(/^(?:nutrient\s*content\s*claims?|dietary\s*method|allergen[-\s]*free\s*statements?)$/i.test(sp.k)){
        String(sp.v||'').split(/[,;|•]/).forEach(part=>{
          const tok=part.trim();
          if(!tok||/^(?:none|n\/?a|no\s+claims?)$/i.test(tok))return;
          let matched=false;
          for(const [label,re] of CLAIM_RULES){if(re.test(tok)){addClaim(label);matched=true;}}
          if(!matched&&tok.length>=3&&tok.length<=32)addClaim(tok);
        });
      }
    }
    return out;
  };
  const extractAllergens=(ingredients,specPairs)=>{
    const out=[];
    const seen=new Set();
    const addAll=raw=>{
      String(raw||'').replace(/^contains\s*:?\s*/i,'').split(/[,;/]|\band\b/i).forEach(p=>{
        let s=p.replace(/\.+$/,'').replace(/\s+/g,' ').trim();
        if(!s||s.length>40||/^(?:none|n\/?a|unknown|no\s+allergens?|allergen\s*free)$/i.test(s))return;
        if(/free\s+from|does\s+not\s+contain|may\s+contain/i.test(s))return;
        s=s.replace(/\b\w/g,ch=>ch.toUpperCase());
        const k=s.toLowerCase();
        if(!seen.has(k)){seen.add(k);out.push(s);}
      });
    };
    for(const sp of (specPairs||[])){
      if(/allergen/i.test(sp.k)&&!/allergen[-\s]*free/i.test(sp.k)){
        if(!/free\s+from|does\s+not\s+contain|no\s+allergens/i.test(sp.v))addAll(sp.v);
      }
    }
    const ing=String(ingredients||'');
    const cm=ing.match(/\bCONTAINS\s*:\s*([^.;\n()]+)/i);
    if(cm&&!/less\s+than|\d+%/i.test(cm[1]))addAll(cm[1]);
    return out;
  };
  const collectSpecs=(root,out,seen,d=0)=>{
    if(!root||typeof root!=='object'||d>6)return;
    if(seen.has(root))return;seen.add(root);
    if(Array.isArray(root)){for(const x of root)collectSpecs(x,out,seen,d+1);return;}
    const k=String(root.name||root.key||root.label||root.title||'').trim();
    const rawV=root.value!=null?root.value:(root.displayValue!=null?root.displayValue:root.values);
    if(k&&rawV!=null&&typeof rawV!=='object'){
      const v=stripHtml(rawV);
      if(v)out.push({k,v});
    }else if(k&&Array.isArray(rawV)){
      const v=rawV.map(x=>typeof x==='object'?(x.name||x.value||x.label||''):x).map(stripHtml).filter(Boolean).join(', ');
      if(v)out.push({k,v});
    }
    for(const [pk,pv] of Object.entries(root)){
      if(pv&&typeof pv==='object')collectSpecs(pv,out,seen,d+1);
    }
  };
  const skipKeyRe=/recommend|carousel|sponsor|upsell|similar|alsobought|addata|facet|filter|ads|banner|purchaseOrderId/i;
  const collectOrderIds=(root,set,seen,d=0)=>{
    if(!root||typeof root!=='object'||d>10)return;
    if(seen.has(root))return;seen.add(root);
    if(Array.isArray(root)){for(const x of root)collectOrderIds(x,set,seen,d+1);return;}
    for(const [k,v] of Object.entries(root)){
      if(skipKeyRe.test(k))continue;
      if(typeof v==='string'){
        const sv=v.trim();
        if(/^(?:orderId|displayOrderId)$/i.test(k)&&/^[0-9-]{8,}$/.test(sv))set.add(sv);
        const m=sv.match(/\/orders\/([0-9-]{8,})/);if(m)set.add(m[1]);
        const tm=sv.match(/\b(2000\d{11,13})\b/);if(tm)set.add(tm[1]);
      }else if(v&&typeof v==='object'){collectOrderIds(v,set,seen,d+1);}
    }
  };
  const scanReactOrderIds=(el,set)=>{
    if(!el)return;
    const keys=Object.keys(el).filter(k=>k.startsWith('__reactProps')||k.startsWith('__reactFiber')||k.startsWith('__reactInternalInstance'));
    for(const k of keys){
      let cur=el[k];
      if(k.startsWith('__reactProps')){collectOrderIds(cur,set,new Set(),0);continue;}
      for(let up=0;up<12&&cur;up++){
        if(cur.memoizedProps)collectOrderIds(cur.memoizedProps,set,new Set(),0);
        if(cur.pendingProps)collectOrderIds(cur.pendingProps,set,new Set(),0);
        cur=cur.return;
      }
    }
  };
  const parseIpId=url=>{
    const m=String(url||'').match(/\/ip\/(?:[^/?#]+\/)?(\d{5,15})(?:[?#]|$)/);
    return m?m[1]:'';
  };
  let loggedSample=false;
  const extractFromObj=(root,out,seen)=>{
    if(!root||typeof root!=='object')return;
    if(seen.has(root))return;seen.add(root);
    if(Array.isArray(root)){for(const x of root)extractFromObj(x,out,seen);return;}
    const info=root.productInfo&&typeof root.productInfo==='object'?root.productInfo:root;
    const rawName=info.name||info.productName||info.title||root.name||root.productName||root.title||'';
    const hasSig=Boolean(root.productInfo||root.linePrice||root.unitPrice||root.priceInfo||root.orderPrice||root.usItemId||root.offerId||root.upc||info.usItemId||info.upc||(root.quantity!=null&&rawName));
    if(typeof rawName==='string'&&rawName.trim().length>=2&&hasSig&&!/^(orders?|my items|account|cart|home)$/i.test(rawName.trim())){
      const nm=rawName.trim();
      const img=String(info.imageInfo?.thumbnailUrl||info.imageInfo?.url||info.thumbnailUrl||info.imageUrl||root.imageInfo?.thumbnailUrl||root.thumbnailUrl||root.imageUrl||'').trim();
      if(!/\*{4,}/.test(nm)&&!/hw-pharmacy-pill/i.test(img)){
        const qty=Math.max(1,parseInt(root.quantity||root.qty||root.orderedQty||root.fulfilledQuantity||1,10)||1);
        const pi=root.priceInfo||info.priceInfo||{};
        const up=parsePrice(pi.unitPrice)||parsePrice(pi.itemPrice)||parsePrice(root.unitPrice)||parsePrice(root.itemPrice)||parsePrice(pi.currentPrice)||parsePrice(info.priceInfo?.currentPrice)||parsePrice(info.price)||parsePrice(root.price)||parsePrice(root.unitPriceInfo);
        const lp=parsePrice(pi.linePrice)||parsePrice(pi.linePriceWithTax)||parsePrice(root.linePrice)||parsePrice(root.totalPrice)||parsePrice(pi.priceDisplay)||parsePrice(root.charges);
        const price=up>0?up:(lp>0?(qty>1?Math.round((lp/qty)*100)/100:lp):0);
        if(price===0&&!loggedSample&&root.productInfo){
          loggedSample=true;
          console.log('Walmart item debug sample:',{keys:Object.keys(root),infoKeys:Object.keys(info),priceInfo:root.priceInfo,charges:root.charges,linePrice:root.linePrice,unitPrice:root.unitPrice,price:root.price});
        }
        const rawBrand=String(info.brand||info.brandName||info.manufacturerName||root.brand||root.brandName||'').trim();
        const brand=rawBrand||inferBrand(nm);
        const upcDigits=String(info.upc||info.gtin||info.primaryUpc||root.upc||root.gtin||'').replace(/\D/g,'');
        const upc=/^\d{8,14}$/.test(upcDigits)?upcDigits:'';
        const usItemId=String(info.usItemId||root.usItemId||info.itemId||root.itemId||'').replace(/\D/g,'')||parseIpId(info.canonicalUrl||root.canonicalUrl);
        out.push({name:nm,price,brand,qty,image_url:img,upc,usItemId});
        if(root.productInfo)return;
      }
    }
    for(const [k,v] of Object.entries(root)){
      if(skipKeyRe.test(k))continue;
      if(v&&typeof v==='object')extractFromObj(v,out,seen);
    }
  };
  const scrapeDomPrices=(doc)=>{
    const priceByName=new Map();
    const usIdByName=new Map();
    doc.querySelectorAll('a[href*="/ip/"]').forEach(a=>{
      const nm=(a.innerText||a.textContent||'').replace(/\s+/g,' ').trim();
      if(!nm||nm.length<3)return;
      const nk=norm(nm);
      const uId=parseIpId(a.getAttribute('href'));
      if(uId&&!usIdByName.has(nk))usIdByName.set(nk,uId);
      let p=a.parentElement;
      for(let i=0;i<5&&p;i++){
        const txt=p.innerText||'';
        const pm=txt.match(/\$\s*(\d{1,3}(?:,\d{3})*\.\d{2})/);
        if(pm&&txt.length<450){
          const qm=txt.match(/\bQty\s*:?\s*(\d+)/i);
          const q=qm?Math.max(1,parseInt(qm[1],10)||1):1;
          const v=parseFloat(pm[1].replace(/,/g,''));
          if(v>0)priceByName.set(nk,q>1?Math.round((v/q)*100)/100:v);
          break;
        }
        p=p.parentElement;
      }
    });
    return {priceByName,usIdByName};
  };
  const scrapeDomCards=()=>{
    const found=[];
    const links=document.querySelectorAll('a[href*="/ip/"]');
    const seenCards=new Set();
    links.forEach(a=>{
      let card=a.closest('[data-testid*="item"],[data-item-id],li,article,section');
      if(!card){
        let p=a.parentElement;
        for(let i=0;i<5&&p;i++){
          if(/\$\d/.test(p.innerText||'')&&p.querySelector('img')){card=p;break;}
          p=p.parentElement;
        }
        card=card||a.parentElement;
      }
      if(!card||seenCards.has(card))return;seenCards.add(card);
      const titleEl=card.querySelector('[data-automation-id="product-title"],[data-testid*="title"]')||a;
      const name=(titleEl.innerText||titleEl.textContent||'').replace(/\s+/g,' ').trim();
      if(!name||name.length<2||/\*{4,}/.test(name))return;
      const txt=card.innerText||'';
      const pm=txt.match(/\$\d{1,3}(?:,\d{3})*\.\d{2}/);
      const cm=txt.match(/(?:bought|purchased|ordered)\s*(\d+)\s*times?/i);
      const img=(card.querySelector('img[src*="walmartimages.com"]')||card.querySelector('img'))?.src||'';
      const usItemId=parseIpId(a.getAttribute('href'));
      found.push({name,price:pm?parsePrice(pm[0]):0,brand:inferBrand(name),qty:cm?parseInt(cm[1],10)||1:1,image_url:img,upc:'',usItemId});
    });
    return found;
  };
  const map=new Map();
  const merge=(it,perOrder)=>{
    const k=norm(it.name);if(!k)return;
    const cur=map.get(k)||{name:it.name,price:0,brand:'',count:0,image_url:'',upc:'',usItemId:'',department:'',department_path:[],ingredients:'',allergens:[],nutrient_claims:[]};
    if(perOrder&&perOrder.has(k)){
      if(it.price>0&&(!cur.price||it.price<cur.price))cur.price=it.price;
      if(it.brand&&!cur.brand)cur.brand=it.brand;
      if(it.image_url&&!cur.image_url)cur.image_url=it.image_url;
      if(it.upc&&!cur.upc)cur.upc=it.upc;
      if(it.usItemId&&!cur.usItemId)cur.usItemId=it.usItemId;
      map.set(k,cur);return;
    }
    if(perOrder)perOrder.add(k);
    cur.count+=Math.max(1,it.qty||1);
    if(it.price>0&&(!cur.price||it.price<cur.price))cur.price=it.price;
    if(it.brand&&!cur.brand)cur.brand=it.brand;
    if(it.image_url&&!cur.image_url)cur.image_url=it.image_url;
    if(it.upc&&!cur.upc)cur.upc=it.upc;
    if(it.usItemId&&!cur.usItemId)cur.usItemId=it.usItemId;
    map.set(k,cur);
  };
  const getNextData=(doc)=>{
    try{return JSON.parse(doc.getElementById('__NEXT_DATA__')?.textContent||'{}');}catch(_){return {};}
  };
  const path=location.pathname||'';
  let ordersScanned=0;
  if(path.includes('/orders')){
    const idSet=new Set();
    const curM=path.match(/\/orders\/([0-9-]{8,})/);if(curM)idSet.add(curM[1]);
    const scanOrderListDoc=(doc,isLive)=>{
      const before=idSet.size;
      doc.querySelectorAll('a[href*="/orders/"]').forEach(a=>{
        const m=(a.getAttribute('href')||'').match(/\/orders\/([0-9-]{8,})/);
        if(m)idSet.add(m[1]);
      });
      collectOrderIds(getNextData(doc),idSet,new Set(),0);
      if(isLive){
        doc.querySelectorAll('button,a,[role="button"],[data-testid*="order"],[data-automation-id*="order"]').forEach(el=>{
          const t=(el.innerText||el.textContent||'').trim();
          if(/view\s+details|order\s+details|see\s+details/i.test(t)||el.matches('[data-testid*="order"],[data-automation-id*="order"]')){
            scanReactOrderIds(el,idSet);
          }
        });
        const bodyTxt=(doc.body&&doc.body.innerText)||'';
        const tms=bodyTxt.match(/\b2000\d{11,13}\b/g)||[];
        tms.forEach(id=>idSet.add(id));
      }
      return idSet.size-before;
    };
    const isEnabledBtn=el=>{
      if(!el||el.disabled)return false;
      if(el.getAttribute('aria-disabled')==='true')return false;
      if(/\bdisabled\b/i.test(el.className||''))return false;
      if(el.closest('[class*="carousel" i],[data-testid*="carousel" i]'))return false;
      const aria=el.getAttribute('aria-label')||'';
      if(/\b(?:slide|carousel|previous|prev)\b/i.test(aria))return false;
      if(el.offsetParent===null&&getComputedStyle(el).position!=='fixed')return false;
      return true;
    };
    const findNextBtn=()=>{
      const sels=['button[data-testid="NextPage"]','a[data-testid="NextPage"]','button[aria-label*="Next"]','a[aria-label*="Next"]','[data-automation-id="next-page"]'];
      for(const sel of sels){
        for(const el of document.querySelectorAll(sel)){if(isEnabledBtn(el))return el;}
      }
      for(const el of document.querySelectorAll('button,a,[role="button"]')){
        if(!isEnabledBtn(el))continue;
        const txt=(el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
        if(/^(?:next(?:\s*page)?|load\s*more|show\s*more|see\s*more|view\s*more)$/i.test(txt))return el;
      }
      return null;
    };
    scanOrderListDoc(document,true);
    if(!curM){
      for(let pg=2;pg<=MAX_PAGES&&idSet.size<MAX_ORDERS;pg++){
        const nextBtn=findNextBtn();
        if(!nextBtn)break;
        console.log('Clicking orders pagination ('+pg+'/'+MAX_PAGES+', '+idSet.size+' orders found so far)...');
        const prevSig=Array.from(document.querySelectorAll('a[href*="/orders/"],button')).slice(0,30).map(x=>(x.innerText||'').trim()).join('|');
        const beforeSz=idSet.size;
        try{nextBtn.scrollIntoView({block:'center',behavior:'instant'});}catch(_){}
        nextBtn.click();
        let changed=false;
        for(let w=0;w<16;w++){
          await sleep(300);
          scanOrderListDoc(document,true);
          const curSig=Array.from(document.querySelectorAll('a[href*="/orders/"],button')).slice(0,30).map(x=>(x.innerText||'').trim()).join('|');
          if(idSet.size>beforeSz||curSig!==prevSig){
            changed=true;
            await sleep(500);
            scanOrderListDoc(document,true);
            break;
          }
        }
        if(!changed&&idSet.size===beforeSz)break;
      }
    }
    const ids=Array.from(idSet).slice(0,MAX_ORDERS);
    console.log('Found '+ids.length+' Walmart order(s) across pages to fetch in full...');
    for(let i=0;i<ids.length;i++){
      const oid=ids[i];
      console.log('Fetching order '+(i+1)+'/'+ids.length+' ('+oid+')...');
      try{
        const res=await fetch('/orders/'+encodeURIComponent(oid),{credentials:'include'});
        if(res.ok){
          const html=await res.text();
          const doc=new DOMParser().parseFromString(html,'text/html');
          const nd=getNextData(doc);
          const items=[];extractFromObj(nd,items,new Set());
          const domScraped=scrapeDomPrices(doc);
          items.forEach(it=>{
            const nk=norm(it.name);
            if(!it.price){const dp=domScraped.priceByName.get(nk);if(dp>0)it.price=dp;}
            if(!it.usItemId){const uId=domScraped.usIdByName.get(nk);if(uId)it.usItemId=uId;}
          });
          const perOrder=new Set();
          items.forEach(it=>merge(it,perOrder));
          ordersScanned++;
        }
      }catch(e){console.warn('Order '+oid+' failed:',e);}
      if(i+1<ids.length)await sleep(400);
    }
  }
  if(map.size===0||path.includes('/my-items')){
    const ndItems=[];extractFromObj(getNextData(document),ndItems,new Set());
    ndItems.forEach(it=>merge(it,null));
    scrapeDomCards().forEach(it=>merge(it,null));
  }
  const items=Array.from(map.values()).sort((a,b)=>(b.count-a.count)||a.name.localeCompare(b.name));
  if(ENRICH_DETAILS){
    const toEnrich=items.filter(x=>x.usItemId);
    const ipCache=new Map();
    console.log('Enriching '+toEnrich.length+' item(s) via /ip/<usItemId>...');
    for(let i=0;i<toEnrich.length;i++){
      const item=toEnrich[i];
      const uId=item.usItemId;
      try{
        let payload=ipCache.get(uId);
        if(!payload){
          console.log('Enriching '+(i+1)+'/'+toEnrich.length+': '+item.name.slice(0,48)+' ('+uId+')');
          const res=await fetch('/ip/'+encodeURIComponent(uId),{credentials:'include'});
          if(res.ok){
            const pdoc=new DOMParser().parseFromString(await res.text(),'text/html');
            const nd=getNextData(pdoc);
            const d=nd?.props?.pageProps?.initialData?.data||{};
            const prod=d.product||{};
            const idml=d.idml||{};
            const rawCatPath=Array.isArray(prod.category?.path)?prod.category.path:(Array.isArray(idml.category?.path)?idml.category.path:[]);
            const deptPath=rawCatPath.map(x=>String(x?.name||'').trim()).filter(Boolean);
            const ing=stripHtml(idml.ingredients?.ingredients?.value||idml.ingredients?.value||'');
            const specPairs=[];
            collectSpecs(idml.specifications,specPairs,new Set());
            collectSpecs(idml.specificationsV2,specPairs,new Set());
            collectSpecs(prod.specifications,specPairs,new Set());
            const specsText=specPairs.map(p=>p.k+': '+p.v).join(' | ');
            const descText=[item.name,stripHtml(prod.shortDescription||idml.shortDescription||''),stripHtml(prod.longDescription||idml.longDescription||''),specsText].filter(Boolean).join(' ');
            const upcDigits=String(prod.upc||prod.gtin||'').replace(/\D/g,'');
            const pImg=String(prod.imageInfo?.thumbnailUrl||prod.imageInfo?.allImages?.[0]?.url||'').trim();
            payload={
              brand:String(prod.brand||'').trim(),
              upc:/^\d{8,14}$/.test(upcDigits)?upcDigits:'',
              department_path:deptPath,
              department:deptPath.join(' > '),
              ingredients:ing,
              allergens:extractAllergens(ing,specPairs),
              nutrient_claims:extractClaims(descText,specPairs),
              image_url:pImg
            };
            ipCache.set(uId,payload);
          }
          if(i+1<toEnrich.length)await sleep(450);
        }
        if(payload){
          item.brand=payload.brand||item.brand||inferBrand(item.name);
          if(payload.upc)item.upc=payload.upc;
          if(payload.department_path.length){
            item.department_path=payload.department_path;
            item.department=payload.department;
          }
          if(payload.ingredients)item.ingredients=payload.ingredients;
          if(payload.allergens.length)item.allergens=payload.allergens;
          if(payload.nutrient_claims.length)item.nutrient_claims=payload.nutrient_claims;
          if(payload.image_url&&!item.image_url)item.image_url=payload.image_url;
        }
      }catch(e){console.warn('Enrich '+uId+' failed:',e);}
    }
  }
  items.forEach(it=>{
    if(!it.brand)it.brand=inferBrand(it.name);
    if(!it.nutrient_claims||!it.nutrient_claims.length){
      it.nutrient_claims=extractClaims(it.name,[]);
    }
  });
  const withPrices=items.filter(x=>x.price>0).length;
  const withBrands=items.filter(x=>x.brand).length;
  const withDepts=items.filter(x=>x.department).length;
  const withIngs=items.filter(x=>x.ingredients).length;
  const withClaims=items.filter(x=>x.nutrient_claims&&x.nutrient_claims.length).length;
  const out=JSON.stringify({source:'walmart',exported_at:new Date().toISOString(),orders_scanned:ordersScanned,items},null,2);
  window.__wmOut=out;
  try{
    const blob=new Blob([out],{type:'application/json'});
    const a=document.createElement('a');
    a.href=URL.createObjectURL(blob);
    a.download='walmart_history.json';
    document.body.appendChild(a);a.click();a.remove();
  }catch(_){}
  let copied=false;
  try{await navigator.clipboard.writeText(out);copied=true;}catch(_){}
  console.log('✅ Extracted '+items.length+' items ('+withPrices+' priced, '+withBrands+' branded, '+withDepts+' departments, '+withIngs+' ingredients, '+withClaims+' with claims) across '+ordersScanned+' order(s). '+(copied?'Copied to clipboard! ':'Run copy(window.__wmOut) to copy JSON, or upload walmart_history.json.'));
})();`;

// =============================================================================
// 1-Click Multi-Store Sync Bookmarklet Template (7 Stores + Instacart)
// =============================================================================
/*
 * Dynamically embeds `window.location.origin` into `__HA_ORIGIN__` and bridges scraped
 * store data back to Home Assistant via `window.open` + `postMessage` (instead of `fetch`),
 * avoiding HTTPS->HTTP mixed-content, CORS, and Private Network Access blocks over both
 * local LAN HTTP and remote HTTPS origins.
 *
 * Runtime behavior inside the target store tab:
 *   - Store detection: identifies Walmart, Market 32/Price Chopper, Hannaford, Target,
 *     BJ's, Costco, Aldi, or Instacart (via storefront page hints). On unsupported hosts,
 *     renders a draggable launcher panel with direct links to all 7 portals.
 *   - Handshake protocol: opens `/dashboard-shopping?wm_sync=1`, polls `hub_wm_hello`
 *     until HA replies `hub_wm_ready` with saved `us_item_ids` / `top_items`, sends
 *     scraped results via `hub_wm_payload`, and awaits `hub_wm_ack` (falling back to a
 *     local JSON file download if the HA window was closed or blocked).
 *   - Walmart branch: offers Quick Refresh (Page 1 orders + live `/ip/` price checks for
 *     saved `us_item_ids`) and Full Multi-Page Sync (up to 10 pages / 100 orders).
 *   - Generic store branch: extracts structured products from `__NEXT_DATA__`, JSON-LD,
 *     `__TGT_DATA__`, `__INITIAL_STATE__`, DOM product cards, and order tables (including
 *     Target order-detail traversal), supports live shelf price checks against saved items,
 *     and falls back to sending clean page text (`raw_text`) for backend AI receipt parsing.
 */
const WALMART_BOOKMARKLET_TEMPLATE = String.raw`(function(){
  const HA_ORIGIN="__HA_ORIGIN__";
  const STORES={
    walmart:{id:'walmart',name:'Walmart',color:'#0071ce',accent:'#38bdf8',portal:'https://www.walmart.com/orders',search:'/search?q='},
    market32:{id:'market32',name:'Market 32',color:'#ef4444',accent:'#f87171',portal:'https://shop.pricechopper.com',search:'/store/search?q='},
    hannaford:{id:'hannaford',name:'Hannaford',color:'#dc2626',accent:'#fb7185',portal:'https://www.hannaford.com',search:'/search/product?keyword='},
    target:{id:'target',name:'Target',color:'#cc0000',accent:'#fb7185',portal:'https://www.target.com/orders',search:'/s?searchTerm='},
    bjs:{id:'bjs',name:"BJ's Wholesale",color:'#e11d48',accent:'#fda4af',portal:'https://www.bjs.com/myAccount/orderHistory',search:'/search/'},
    costco:{id:'costco',name:'Costco',color:'#1d4ed8',accent:'#60a5fa',portal:'https://www.costco.com/OrderStatusCmd',search:'/CatalogSearch?keyword='},
    aldi:{id:'aldi',name:'Aldi',color:'#2563eb',accent:'#60a5fa',portal:'https://shop.aldi.us',search:'/results?searchText='}
  };
  const PORTAL_LIST=[
    {label:'Walmart Orders \u2197',url:'https://www.walmart.com/orders',color:'#0ea5e9'},
    {label:'Market 32 \u2197',url:'https://shop.pricechopper.com',color:'#ef4444'},
    {label:'Hannaford \u2197',url:'https://www.hannaford.com',color:'#dc2626'},
    {label:'Target Purchases \u2197',url:'https://www.target.com/orders',color:'#f43f5e'},
    {label:"BJ's Orders \u2197",url:'https://www.bjs.com/myAccount/orderHistory',color:'#e11d48'},
    {label:'Costco Orders \u2197',url:'https://www.costco.com/OrderStatusCmd',color:'#1d4ed8'},
    {label:'Aldi Online \u2197',url:'https://shop.aldi.us',color:'#2563eb'}
  ];
  const host=(location.hostname||'').toLowerCase();
  let storeId='';
  let isInstacart=false;
  if(/(?:^|\.)walmart\.com$/.test(host))storeId='walmart';
  else if(/(?:^|\.)pricechopper\.com$/.test(host))storeId='market32';
  else if(/(?:^|\.)hannaford\.com$/.test(host))storeId='hannaford';
  else if(/(?:^|\.)target\.com$/.test(host))storeId='target';
  else if(/(?:^|\.)bjs\.com$/.test(host))storeId='bjs';
  else if(/(?:^|\.)costco\.com$/.test(host))storeId='costco';
  else if(/(?:^|\.)aldi\.us$/.test(host))storeId='aldi';
  else if(/(?:^|\.)instacart\.com$/.test(host)){
    isInstacart=true;
    const hint=((location.pathname||'')+' '+(document.title||'')+' '+((document.body&&document.body.innerText||'').slice(0,1800))).toLowerCase();
    if(/price\s*chopper|market\s*32/.test(hint))storeId='market32';
    else if(/\baldi\b/.test(hint))storeId='aldi';
    else if(/\bcostco\b/.test(hint))storeId='costco';
    else if(/\bbj'?s\b/.test(hint))storeId='bjs';
    else if(/\bhannaford\b/.test(hint))storeId='hannaford';
    else storeId='market32';
  }
  const storeMeta=STORES[storeId]||null;

  try{if(typeof window.__hubWmCleanup==='function')window.__hubWmCleanup();}catch(_){}

  const oldPanel=document.getElementById('hub-wm-sync-panel');
  if(oldPanel)oldPanel.remove();
  const panel=document.createElement('div');
  panel.id='hub-wm-sync-panel';
  const hdrCol=storeMeta?storeMeta.color:'#0ea5e9';
  const hdrAcc=storeMeta?storeMeta.accent:'#38bdf8';
  const hdrDot=storeMeta?'<span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:'+hdrCol+';box-shadow:0 0 8px '+hdrAcc+';margin-right:7px;vertical-align:middle;"></span>':'';
  const hdrTitle=storeMeta?(hdrDot+'\u26a1 '+storeMeta.name+' \u2192 HA'):'\u26a1 Sync Store \u2192 HA';

  const baseCss=
    '<style>'+
    '#hub-wm-sync-panel{position:fixed;top:14px;right:14px;z-index:2147483647;width:356px;max-width:calc(100vw - 24px);background:rgba(15,23,42,0.96);color:#f8fafc;border:1px solid rgba(56,189,248,0.48);border-radius:16px;box-shadow:0 18px 48px rgba(2,6,23,0.72);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:13px;line-height:1.4;overflow:hidden;backdrop-filter:blur(12px);}'+
    '#hub-wm-sync-panel *{box-sizing:border-box;font-family:inherit;}'+
    '#hub-wm-hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:11px 13px;background:linear-gradient(135deg,rgba(15,23,42,0.85),rgba(30,41,59,0.72));border-bottom:1px solid rgba(148,163,184,0.22);cursor:move;user-select:none;}'+
    '#hub-wm-close{appearance:none;border:1px solid rgba(148,163,184,0.3);background:rgba(255,255,255,0.08);color:#f8fafc;width:26px;height:26px;border-radius:8px;font-weight:900;font-size:13px;cursor:pointer;line-height:1;}'+
    '#hub-wm-close:hover{background:rgba(239,68,68,0.35);}'+
    '#hub-wm-body{padding:12px 13px;display:flex;flex-direction:column;gap:9px;}'+
    '#hub-wm-badge{display:inline-flex;align-items:center;gap:6px;align-self:flex-start;padding:4px 10px;border-radius:999px;font-size:11.5px;font-weight:800;border:1px solid rgba(56,189,248,0.45);background:rgba(14,165,233,0.16);color:#bae6fd;}'+
    '#hub-wm-badge.ok{border-color:rgba(52,211,153,0.55);background:rgba(16,185,129,0.2);color:#6ee7b7;}'+
    '.hub-wm-btn{appearance:none;width:100%;border-radius:11px;padding:10px 12px;font-size:12.5px;font-weight:800;cursor:pointer;border:1px solid rgba(148,163,184,0.28);background:rgba(255,255,255,0.08);color:#f8fafc;text-align:left;display:flex;align-items:center;justify-content:space-between;gap:8px;transition:opacity 0.14s,transform 0.1s;}'+
    '.hub-wm-btn.primary{background:linear-gradient(135deg,'+hdrCol+',#0ea5e9);border-color:rgba(125,211,252,0.65);color:#fff;}'+
    '.hub-wm-btn.warn{background:rgba(239,68,68,0.24);border-color:rgba(248,113,113,0.55);color:#fecaca;justify-content:center;text-align:center;}'+
    '.hub-wm-btn.save{background:rgba(16,185,129,0.22);border-color:rgba(52,211,153,0.55);color:#6ee7b7;justify-content:center;text-align:center;}'+
    '.hub-wm-btn:disabled{opacity:0.48;cursor:not-allowed;}'+
    '.hub-wm-portals{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px;}'+
    '.hub-wm-portal{display:inline-flex;align-items:center;gap:5px;padding:6px 10px;border-radius:999px;background:rgba(255,255,255,0.08);border:1px solid rgba(148,163,184,0.3);color:#f8fafc;text-decoration:none;font-size:11.5px;font-weight:800;}'+
    '.hub-wm-portal:hover{background:rgba(56,189,248,0.22);border-color:rgba(56,189,248,0.55);}'+
    '#hub-wm-prog-wrap{display:none;flex-direction:column;gap:7px;padding:9px 10px;border-radius:11px;background:rgba(2,6,23,0.58);border:1px solid rgba(148,163,184,0.2);}'+
    '#hub-wm-bar-bg{width:100%;height:7px;border-radius:999px;background:rgba(148,163,184,0.2);overflow:hidden;}'+
    '#hub-wm-bar{height:100%;width:0%;background:linear-gradient(90deg,#38bdf8,#34d399);transition:width 0.18s ease;}'+
    '</style>';

  if(!storeMeta){
    const chipsHtml=PORTAL_LIST.map(p=>'<a class="hub-wm-portal" href="'+p.url+'" target="_blank" rel="noopener noreferrer"><span style="width:7px;height:7px;border-radius:50%;background:'+p.color+';display:inline-block;"></span>'+p.label+'</a>').join('');
    panel.innerHTML=baseCss+
      '<div id="hub-wm-hdr"><span style="font-weight:900;font-size:13.5px;">'+hdrTitle+'</span><button type="button" id="hub-wm-close" title="Close">\u2715</button></div>'+
      '<div id="hub-wm-body">'+
        '<div style="padding:8px 10px;border-radius:11px;background:rgba(245,158,11,0.16);border:1px solid rgba(251,191,36,0.45);color:#fde68a;font-size:12px;font-weight:700;">Open one of your 7 supported store portals while signed in, then click this bookmarklet again:</div>'+
        '<div class="hub-wm-portals">'+chipsHtml+'</div>'+
      '</div>';
    document.body.appendChild(panel);
    const elCloseU=panel.querySelector('#hub-wm-close');
    const elHdrU=panel.querySelector('#hub-wm-hdr');
    let dOn=false,dSx=0,dSy=0,dL=0,dT=0;
    const mv=ev=>{if(!dOn)return;panel.style.left=Math.max(6,Math.min(window.innerWidth-panel.offsetWidth-6,dL+(ev.clientX-dSx)))+'px';panel.style.top=Math.max(6,Math.min(window.innerHeight-50,dT+(ev.clientY-dSy)))+'px';panel.style.right='auto';};
    const up=()=>{dOn=false;};
    elHdrU.addEventListener('mousedown',ev=>{if(ev.target===elCloseU)return;dOn=true;const r=panel.getBoundingClientRect();dSx=ev.clientX;dSy=ev.clientY;dL=r.left;dT=r.top;ev.preventDefault();});
    document.addEventListener('mousemove',mv);
    document.addEventListener('mouseup',up);
    const rmU=()=>{document.removeEventListener('mousemove',mv);document.removeEventListener('mouseup',up);panel.remove();if(window.__hubWmCleanup===rmU)window.__hubWmCleanup=null;};
    window.__hubWmCleanup=rmU;
    elCloseU.addEventListener('click',rmU);
    return;
  }

  let haWin=null;
  try{haWin=window.open(HA_ORIGIN+'/dashboard-shopping?wm_sync=1','ha_store_sync');}catch(_){}

  let connected=false,savedIds=[],topItems=[],running=false,stopRequested=false,lastPayloadObj=null;
  let helloTimer=null,currentAbort=null,stopWake=null;

  const sleep=ms=>new Promise(r=>{
    const t=setTimeout(()=>{stopWake=null;r();},ms);
    stopWake=()=>{clearTimeout(t);stopWake=null;r();};
  });
  const norm=s=>String(s||'').toLowerCase().replace(/[^a-z0-9\s]/g,' ').replace(/\s+/g,' ').trim();
  const stripHtml=s=>String(s||'').replace(/<[^>]+>/g,' ').replace(/&amp;/gi,'&').replace(/&nbsp;/gi,' ').replace(/\s+/g,' ').trim();
  const absUrl=u=>{
    const s=String(u||'').trim();
    if(!s||/^data:/i.test(s))return '';
    if(/^https?:\/\//i.test(s))return s.slice(0,400);
    if(s.startsWith('//'))return ('https:'+s).slice(0,400);
    if(s.startsWith('/'))return (location.origin+s).slice(0,400);
    return '';
  };
  const parsePrice=(v,d=0)=>{
    if(v==null||d>4)return 0;
    if(typeof v==='number'&&Number.isFinite(v)&&v>0&&v<2000)return Math.round(v*100)/100;
    if(typeof v==='string'){
      const m=v.match(/\$?\s*(\d{1,3}(?:,\d{3})*\.\d{2})/);
      return m?parseFloat(m[1].replace(/,/g,'')):0;
    }
    if(Array.isArray(v))return v.length?parsePrice(v[0],d+1):0;
    if(typeof v==='object'){
      for(const k of ['value','price','amount','displayValue','priceString','displayPrice','finalPrice','currentPrice','current_retail','formatted_current_price','unitPrice','itemPrice','linePrice','reg_retail','lowPrice']){
        if(v[k]!=null){const p=parsePrice(v[k],d+1);if(p>0)return p;}
      }
    }
    return 0;
  };
  const KNOWN_BRANDS=['Great Value','Marketside','Mainstays','Equate',"Parent's Choice",'Wonder Nation','Thyme & Table','Better Homes & Gardens',"Member's Mark",'Kirkland Signature','Good & Gather','Market Pantry','Favorite Day','Up & Up','Simply Nature','Specially Selected','Friendly Farms','Clancy\'s','Millville','Bowl & Basket','Paperbird','Nature\'s Promise','Taste of Inspirations','Wellsley Farms','Berkley Jensen','PICS','Price Chopper','Hannaford','Way To Celebrate','Freshness Guaranteed','Kleenex','Poland Spring','Snapple','Capri Sun','Clorox','SPAM','Pillsbury','McCormick','Ocean Spray','Gatorade','Slim Jim',"Sweet Baby Ray's",'HALLS','Cetaphil','Quilted Northern','Pledge','OxiClean','Sterilite','simplehuman','Waterpik','Milk Bone','Country Time','Duck Brand','Handi-Foil','Nespresso','On The Border','Pioneer','Google',"I Can't Believe It's Not Butter!",'Kraft','Heinz',"Kellogg's",'General Mills','Nabisco',"Lay's",'Doritos','Tostitos','Pepsi','Coca-Cola','Chobani','Tyson','Perdue','Barilla',"Campbell's",'Tide','Bounty','Charmin','Dawn','Lysol','Cascade','Hefty','Ziploc','Glad','Reynolds','Nestle',"Hershey's",'Quaker','Cheerios','Goldfish','Oreo','Ritz','Yoplait','Dannon','Sargento','Tillamook','Cabot',"Land O'Lakes","Hellmann's",'Hidden Valley','Prego',"Rao's",'Nature Valley','KIND','Clif',"Annie's","Amy's",'Birds Eye',"Stouffer's",'DiGiorno',"Totino's",'Eggo','Breyers',"Ben & Jerry's",'Tropicana','Simply','Minute Maid','Fairlife','Silk','Almond Breeze','Oatly','Starbucks','Folgers',"Dunkin'",'Lipton','Colgate','Crest','Oral-B','Dove','CeraVe','Neutrogena','Aveeno','Pantene','Old Spice','Degree','Secret','Gillette','Huggies','Pampers','Purina','Pedigree','Blue Buffalo','Tidy Cats','Arm & Hammer','Febreze','Swiffer','Mr. Clean','Scrub Daddy','Windex','Finish','Gain','Downy','Bounce','Scott','Cottonelle','Viva','Dixie','Solo','Chinet','Energizer','Duracell'];
  const inferBrand=name=>{
    const clean=String(name||'').replace(/^\(\d+\s*pack\)\s*/i,'').replace(/[\u00ae\u2122]/g,'').replace(/\u2019/g,"'").trim();
    const lc=clean.toLowerCase();
    for(const b of KNOWN_BRANDS){
      const bl=b.toLowerCase();
      if(lc.startsWith(bl+' ')||lc.startsWith(bl+',')||lc.startsWith(bl+'-')||lc===bl)return b;
    }
    const byM=clean.match(/\bby\s+([A-Z][A-Za-z0-9'&\-\s]{1,26})$/);
    if(byM)return byM[1].trim();
    return '';
  };
  const CLAIM_RULES=[
    ['Gluten-Free',/\bgluten[-\s]*free\b/i],
    ['Organic',/\b(?:usda\s+)?organic\b/i],
    ['No Salt Added',/\bno\s+salt\s+added\b|\bwithout\s+added\s+salt\b|\bunsalted\b/i],
    ['Low Sodium',/\blow[-\s]*sodium\b/i],
    ['Sugar-Free',/\bsugar[-\s]*free\b|\bzero\s+sugar\b/i],
    ['No Sugar Added',/\bno\s+(?:sugar\s+added|added\s+sugar)\b|\bunsweetened\b/i],
    ['Dairy-Free',/\bdairy[-\s]*free\b|\bnon[-\s]*dairy\b/i],
    ['Lactose-Free',/\blactose[-\s]*free\b/i],
    ['Nut-Free',/\b(?:tree\s+)?nut[-\s]*free\b/i],
    ['Peanut-Free',/\bpeanut[-\s]*free\b/i],
    ['Soy-Free',/\bsoy[-\s]*free\b/i],
    ['Non-GMO',/\bnon[-\s]*gmo\b/i],
    ['High Protein',/\bhigh[-\s]*protein\b|\bgood\s+source\s+of\s+protein\b/i],
    ['Whole Grain',/\bwhole[-\s]*grain\b|\b100%\s+whole\s+wheat\b/i],
    ['Keto',/\bketo(?:[-\s]*(?:friendly|certified))?\b/i],
    ['Vegan',/\bvegan\b/i],
    ['Vegetarian',/\bvegetarian\b/i],
    ['Kosher',/\bkosher\b/i],
    ['Fat-Free',/\bfat[-\s]*free\b|\b0g?\s+fat\b/i],
    ['Low Fat',/\blow[-\s]*fat\b/i],
    ['Reduced Fat',/\breduced[-\s]*fat\b|\blight\s+fat\b/i],
    ['No Artificial Flavors',/\bno\s+artificial\s+flavou?rs?\b|\bno\s+artificial\b[^.]{0,45}\bflavou?rs?\b/i],
    ['No Artificial Colors/Dyes',/\bno\s+artificial\s+(?:colou?rs?|dyes?)\b|\bno\s+synthetic\s+(?:colou?rs?|dyes?)\b|\bno\s+artificial\b[^.]{0,45}\b(?:colou?rs?|dyes?)\b/i],
    ['No Preservatives',/\bno\s+(?:artificial\s+|added\s+)?preservatives?\b|\bno\s+artificial\b[^.]{0,55}\bpreservatives?\b/i],
    ['No High Fructose Corn Syrup',/\bno\s+(?:high\s+fructose\s+corn\s+syrup|hfcs)\b/i],
    ['Cage-Free',/\bcage[-\s]*free\b/i],
    ['Pasture-Raised',/\bpasture[-\s]*raised\b/i],
    ['Grass-Fed',/\bgrass[-\s]*fed\b/i],
    ['Wild-Caught',/\bwild[-\s]*caught\b/i]
  ];
  const extractClaims=(text,specPairs)=>{
    const cleanTxt=String(text||'').replace(/\b(?:non[-\s]*organic|not\s+organic)\b/gi,' ');
    const out=[],seen=new Set();
    const addClaim=c=>{
      const v=String(c||'').trim();
      if(!v||v.length>42)return;
      const k=v.toLowerCase();
      if(!seen.has(k)){seen.add(k);out.push(v);}
    };
    for(const [label,re] of CLAIM_RULES){if(re.test(cleanTxt))addClaim(label);}
    for(const sp of (specPairs||[])){
      if(/^(?:nutrient\s*content\s*claims?|dietary\s*method|allergen[-\s]*free\s*statements?)$/i.test(sp.k)){
        String(sp.v||'').split(/[,;|\u2022]/).forEach(part=>{
          const tok=part.trim();
          if(!tok||/^(?:none|n\/?a|no\s+claims?)$/i.test(tok))return;
          let matched=false;
          for(const [label,re] of CLAIM_RULES){if(re.test(tok)){addClaim(label);matched=true;}}
          if(!matched&&tok.length>=3&&tok.length<=32)addClaim(tok);
        });
      }
    }
    return out;
  };
  const extractAllergens=(ingredients,specPairs)=>{
    const out=[],seen=new Set();
    const addAll=raw=>{
      String(raw||'').replace(/^contains\s*:?\s*/i,'').split(/[,;/]|\band\b/i).forEach(p=>{
        let s=p.replace(/\.+$/,'').replace(/\s+/g,' ').trim();
        if(!s||s.length>40||/^(?:none|n\/?a|unknown|no\s+allergens?|allergen\s*free)$/i.test(s))return;
        if(/free\s+from|does\s+not\s+contain|may\s+contain/i.test(s))return;
        s=s.replace(/\b\w/g,ch=>ch.toUpperCase());
        const k=s.toLowerCase();
        if(!seen.has(k)){seen.add(k);out.push(s);}
      });
    };
    for(const sp of (specPairs||[])){
      if(/allergen/i.test(sp.k)&&!/allergen[-\s]*free/i.test(sp.k)){
        if(!/free\s+from|does\s+not\s+contain|no\s+allergens/i.test(sp.v))addAll(sp.v);
      }
    }
    const ing=String(ingredients||'');
    const cm=ing.match(/\bCONTAINS\s*:\s*([^.;\n()]+)/i);
    if(cm&&!/less\s+than|\d+%/i.test(cm[1]))addAll(cm[1]);
    return out;
  };
  const collectSpecs=(root,out,seen,d=0)=>{
    if(!root||typeof root!=='object'||d>6)return;
    if(seen.has(root))return;seen.add(root);
    if(Array.isArray(root)){for(const x of root)collectSpecs(x,out,seen,d+1);return;}
    const k=String(root.name||root.key||root.label||root.title||'').trim();
    const rawV=root.value!=null?root.value:(root.displayValue!=null?root.displayValue:root.values);
    if(k&&rawV!=null&&typeof rawV!=='object'){
      const v=stripHtml(rawV);if(v)out.push({k,v});
    }else if(k&&Array.isArray(rawV)){
      const v=rawV.map(x=>typeof x==='object'?(x.name||x.value||x.label||''):x).map(stripHtml).filter(Boolean).join(', ');
      if(v)out.push({k,v});
    }
    for(const [,pv] of Object.entries(root)){if(pv&&typeof pv==='object')collectSpecs(pv,out,seen,d+1);}
  };
  const skipKeyRe=/recommend|carousel|sponsor|upsell|similar|alsobought|addata|facet|filter|ads|banner|purchaseOrderId/i;
  const fetchWithAbort=async url=>{
    const ac=typeof AbortController!=='undefined'?new AbortController():null;
    currentAbort=ac;
    try{
      const opts=ac?{credentials:'include',signal:ac.signal}:{credentials:'include'};
      return await fetch(url,opts);
    }finally{
      if(currentAbort===ac)currentAbort=null;
    }
  };
  const getNextData=doc=>{
    try{return JSON.parse(doc.getElementById('__NEXT_DATA__')?.textContent||'{}');}catch(_){return {};}
  };

  let bodyHtml='';
  if(storeId==='walmart'){
    bodyHtml=
      '<div id="hub-wm-badge">Ready \u2014 standalone fallback</div>'+
      '<button type="button" class="hub-wm-btn primary" id="hub-wm-quick"><span>\u26a1 Quick Refresh (Page 1 Orders + Saved Prices)</span><span style="font-size:11px;opacity:.9;">Fast</span></button>'+
      '<button type="button" class="hub-wm-btn" id="hub-wm-full"><span>\ud83d\udce6 Full Multi-Page Sync (Up to 10 Pages)</span><span style="font-size:11px;opacity:.75;">Deep</span></button>';
  }else{
    const showPriceBtn=['market32','hannaford','target','bjs','aldi'].includes(storeId);
    bodyHtml=
      '<div id="hub-wm-badge">Ready \u2014 standalone fallback</div>'+
      '<button type="button" class="hub-wm-btn primary" id="hub-store-extract"><span>\u26a1 Extract Current Page / Orders</span><span style="font-size:11px;opacity:.9;">Auto</span></button>'+
      (showPriceBtn?'<button type="button" class="hub-wm-btn" id="hub-store-prices"><span>\ud83c\udff7\ufe0f Check Shelf Prices for My Saved Items</span><span style="font-size:11px;opacity:.75;">Live</span></button>':'')+
      '<button type="button" class="hub-wm-btn" id="hub-store-text"><span>\ud83d\udcc4 Send Page Text (AI Parse)</span><span style="font-size:11px;opacity:.75;">Receipt</span></button>';
  }
  panel.innerHTML=baseCss+
    '<div id="hub-wm-hdr"><span style="font-weight:900;font-size:13.5px;">'+hdrTitle+'</span><button type="button" id="hub-wm-close" title="Close">\u2715</button></div>'+
    '<div id="hub-wm-body">'+
      bodyHtml+
      '<div id="hub-wm-prog-wrap">'+
        '<div id="hub-wm-status" style="font-size:12px;font-weight:700;color:#cbd5e1;">Starting...</div>'+
        '<div id="hub-wm-bar-bg"><div id="hub-wm-bar"></div></div>'+
        '<button type="button" class="hub-wm-btn warn" id="hub-wm-stop" style="display:none;">\u23f9 Stop &amp; Send Now</button>'+
        '<button type="button" class="hub-wm-btn save" id="hub-wm-dl" style="display:none;">\ud83d\udcbe Download JSON</button>'+
      '</div>'+
    '</div>';
  document.body.appendChild(panel);

  const elBadge=panel.querySelector('#hub-wm-badge');
  const elQuick=panel.querySelector('#hub-wm-quick');
  const elFull=panel.querySelector('#hub-wm-full');
  const elExtract=panel.querySelector('#hub-store-extract');
  const elPrices=panel.querySelector('#hub-store-prices');
  const elText=panel.querySelector('#hub-store-text');
  const elProg=panel.querySelector('#hub-wm-prog-wrap');
  const elStatus=panel.querySelector('#hub-wm-status');
  const elBar=panel.querySelector('#hub-wm-bar');
  const elStop=panel.querySelector('#hub-wm-stop');
  const elDl=panel.querySelector('#hub-wm-dl');
  const elClose=panel.querySelector('#hub-wm-close');
  const elHdr=panel.querySelector('#hub-wm-hdr');

  const updateBadge=()=>{
    if(connected){
      elBadge.className='ok';
      const cntLbl=storeId==='walmart'
        ?(savedIds.length?' ('+savedIds.length+' items)':'')
        :(topItems.length?' ('+topItems.length+' saved items)':(savedIds.length?' ('+savedIds.length+' items)':''));
      elBadge.textContent='Connected to Home Assistant'+cntLbl;
    }else{
      elBadge.className='';
      elBadge.textContent='Ready \u2014 standalone fallback';
    }
  };
  const setStatus=(msg,col,pct)=>{
    elProg.style.display='flex';
    elStatus.textContent=msg;
    if(col)elStatus.style.color=col;
    if(typeof pct==='number'&&Number.isFinite(pct)){
      elBar.style.width=Math.max(0,Math.min(100,Math.round(pct)))+'%';
    }
  };
  const setRunningUi=isRun=>{
    running=isRun;
    if(elQuick)elQuick.disabled=isRun;
    if(elFull)elFull.disabled=isRun;
    if(elExtract)elExtract.disabled=isRun;
    if(elPrices)elPrices.disabled=isRun;
    if(elText)elText.disabled=isRun;
    elStop.style.display=isRun?'flex':'none';
    elStop.disabled=false;
    elStop.textContent='\u23f9 Stop & Send Now';
  };
  const downloadJson=(payloadObj,fileName)=>{
    try{
      const out=JSON.stringify(payloadObj,null,2);
      const blob=new Blob([out],{type:'application/json'});
      const a=document.createElement('a');
      a.href=URL.createObjectURL(blob);
      a.download=fileName||(storeId==='walmart'?'walmart_history.json':storeId+'_history.json');
      document.body.appendChild(a);a.click();a.remove();
    }catch(_){}
  };
  const sendToHa=(payloadObj,fileName)=>{
    lastPayloadObj=payloadObj;
    elDl.style.display='flex';
    let sentToHa=false;
    if(haWin&&!haWin.closed){
      try{
        haWin.postMessage({type:'hub_wm_payload',data:payloadObj},HA_ORIGIN);
        try{haWin.focus();}catch(_){}
        sentToHa=true;
      }catch(_){}
    }
    const cnt=Array.isArray(payloadObj.items)?payloadObj.items.length:0;
    if(sentToHa){
      setStatus(payloadObj.raw_text&&!cnt?'\u2705 Sent page text to Home Assistant AI parser!':'\u2705 Sent '+cnt+' items to Home Assistant!','#6ee7b7',100);
    }else{
      const fn=fileName||(storeId==='walmart'?'walmart_history.json':storeId+'_history.json');
      downloadJson(payloadObj,fn);
      setStatus('\u26a0\ufe0f HA window closed \u2014 downloaded '+fn+' ('+(cnt||'text')+' items)','#fde68a',100);
    }
  };

  let dragOn=false,dragSx=0,dragSy=0,dragL=0,dragT=0;
  const onDocMove=ev=>{
    if(!dragOn)return;
    const nx=Math.max(6,Math.min(window.innerWidth-panel.offsetWidth-6,dragL+(ev.clientX-dragSx)));
    const ny=Math.max(6,Math.min(window.innerHeight-50,dragT+(ev.clientY-dragSy)));
    panel.style.left=nx+'px';panel.style.top=ny+'px';panel.style.right='auto';
  };
  const onDocUp=()=>{dragOn=false;};
  elHdr.addEventListener('mousedown',ev=>{
    if(ev.target===elClose)return;
    dragOn=true;
    const r=panel.getBoundingClientRect();
    dragSx=ev.clientX;dragSy=ev.clientY;dragL=r.left;dragT=r.top;
    ev.preventDefault();
  });
  document.addEventListener('mousemove',onDocMove);
  document.addEventListener('mouseup',onDocUp);

  const onMsg=e=>{
    if(e.origin!==HA_ORIGIN)return;
    const d=e.data;
    if(!d||typeof d!=='object')return;
    if(d.type==='hub_wm_ready'){
      connected=true;
      if(Array.isArray(d.us_item_ids)){
        const seen=new Set();
        savedIds=[];
        for(const rawId of d.us_item_ids){
          const cid=String(rawId||'').replace(/\D/g,'');
          if(/^\d{5,15}$/.test(cid)&&!seen.has(cid)){seen.add(cid);savedIds.push(cid);}
        }
      }
      if(Array.isArray(d.top_items)){
        topItems=d.top_items.filter(x=>x&&typeof x==='object'&&x.name);
      }
      if(helloTimer){clearInterval(helloTimer);helloTimer=null;}
      updateBadge();
    }else if(d.type==='hub_wm_ack'){
      const rcv=Number(d.received||0);
      setStatus(d.raw_text?'\u2705 Sent page text to Home Assistant AI parser!':'\u2705 Sent '+rcv+' items to Home Assistant!','#6ee7b7',100);
    }
  };
  window.addEventListener('message',onMsg);

  const cleanup=()=>{
    stopRequested=true;
    if(currentAbort){try{currentAbort.abort();}catch(_){}}
    if(stopWake)stopWake();
    if(helloTimer){clearInterval(helloTimer);helloTimer=null;}
    window.removeEventListener('message',onMsg);
    document.removeEventListener('mousemove',onDocMove);
    document.removeEventListener('mouseup',onDocUp);
    panel.remove();
    if(window.__hubWmCleanup===cleanup)window.__hubWmCleanup=null;
  };
  window.__hubWmCleanup=cleanup;
  elClose.addEventListener('click',cleanup);

  const sendHello=()=>{
    try{
      if(haWin&&!haWin.closed&&!connected){
        haWin.postMessage({type:'hub_wm_hello'},HA_ORIGIN);
      }
    }catch(_){}
  };
  sendHello();
  let helloTries=0;
  helloTimer=setInterval(()=>{
    helloTries++;
    if(connected||!haWin||haWin.closed||helloTries>28){
      clearInterval(helloTimer);helloTimer=null;return;
    }
    sendHello();
  },900);

  elStop.addEventListener('click',()=>{
    if(!running)return;
    stopRequested=true;
    elStop.disabled=true;
    elStop.textContent='Stopping & sending...';
    if(currentAbort){try{currentAbort.abort();}catch(_){}}
    if(stopWake)stopWake();
  });
  elDl.addEventListener('click',()=>{
    if(lastPayloadObj)downloadJson(lastPayloadObj);
  });

  if(storeId==='walmart'){
    const addOrderId=(raw,set)=>{
      const s=String(raw||'').trim();
      const digits=s.replace(/-/g,'');
      if(/^2000\d{8,16}$/.test(digits))set.add(s);
    };
    const collectOrderIds=(root,set,seen,d=0)=>{
      if(!root||typeof root!=='object'||d>10)return;
      if(seen.has(root))return;seen.add(root);
      if(Array.isArray(root)){for(const x of root)collectOrderIds(x,set,seen,d+1);return;}
      for(const [k,v] of Object.entries(root)){
        if(skipKeyRe.test(k))continue;
        if(typeof v==='string'){
          const sv=v.trim();
          if(/^(?:orderId|displayOrderId)$/i.test(k))addOrderId(sv,set);
          const m=sv.match(/\/orders\/([0-9-]{8,})/);if(m)addOrderId(m[1],set);
          const tm=sv.match(/\b(2000\d{10,16})\b/);if(tm)addOrderId(tm[1],set);
        }else if(v&&typeof v==='object'){collectOrderIds(v,set,seen,d+1);}
      }
    };
    const scanReactOrderIds=(el,set)=>{
      if(!el)return;
      const keys=Object.keys(el).filter(k=>k.startsWith('__reactProps')||k.startsWith('__reactFiber')||k.startsWith('__reactInternalInstance'));
      for(const k of keys){
        let cur=el[k];
        if(k.startsWith('__reactProps')){collectOrderIds(cur,set,new Set(),0);continue;}
        for(let up=0;up<12&&cur;up++){
          if(cur.memoizedProps)collectOrderIds(cur.memoizedProps,set,new Set(),0);
          if(cur.pendingProps)collectOrderIds(cur.pendingProps,set,new Set(),0);
          cur=cur.return;
        }
      }
    };
    const parseIpId=url=>{
      const m=String(url||'').match(/\/ip\/(?:[^/?#]+\/)?(\d{5,15})(?:[?#]|$)/);
      return m?m[1]:'';
    };
    const extractFromObj=(root,out,seen)=>{
      if(!root||typeof root!=='object')return;
      if(seen.has(root))return;seen.add(root);
      if(Array.isArray(root)){for(const x of root)extractFromObj(x,out,seen);return;}
      const info=root.productInfo&&typeof root.productInfo==='object'?root.productInfo:root;
      const rawName=info.name||info.productName||info.title||root.name||root.productName||root.title||'';
      const hasSig=Boolean(root.productInfo||root.linePrice||root.unitPrice||root.priceInfo||root.orderPrice||root.usItemId||root.offerId||root.upc||info.usItemId||info.upc||(root.quantity!=null&&rawName));
      if(typeof rawName==='string'&&rawName.trim().length>=2&&hasSig&&!/^(orders?|my items|account|cart|home)$/i.test(rawName.trim())){
        const nm=rawName.trim();
        const img=String(info.imageInfo?.thumbnailUrl||info.imageInfo?.url||info.thumbnailUrl||info.imageUrl||root.imageInfo?.thumbnailUrl||root.thumbnailUrl||root.imageUrl||'').trim();
        if(!/\*{4,}/.test(nm)&&!/hw-pharmacy-pill/i.test(img)){
          const qty=Math.max(1,parseInt(root.quantity||root.qty||root.orderedQty||root.fulfilledQuantity||1,10)||1);
          const pi=root.priceInfo||info.priceInfo||{};
          const up=parsePrice(pi.unitPrice)||parsePrice(pi.itemPrice)||parsePrice(root.unitPrice)||parsePrice(root.itemPrice)||parsePrice(pi.currentPrice)||parsePrice(info.priceInfo?.currentPrice)||parsePrice(info.price)||parsePrice(root.price)||parsePrice(root.unitPriceInfo);
          const lp=parsePrice(pi.linePrice)||parsePrice(pi.linePriceWithTax)||parsePrice(root.linePrice)||parsePrice(root.totalPrice)||parsePrice(pi.priceDisplay)||parsePrice(root.charges);
          const price=up>0?up:(lp>0?(qty>1?Math.round((lp/qty)*100)/100:lp):0);
          const rawBrand=String(info.brand||info.brandName||info.manufacturerName||root.brand||root.brandName||'').trim();
          const brand=rawBrand||inferBrand(nm);
          const upcDigits=String(info.upc||info.gtin||info.primaryUpc||root.upc||root.gtin||'').replace(/\D/g,'');
          const upc=/^\d{8,14}$/.test(upcDigits)?upcDigits:'';
          const usItemId=String(info.usItemId||root.usItemId||info.itemId||root.itemId||'').replace(/\D/g,'')||parseIpId(info.canonicalUrl||root.canonicalUrl);
          out.push({name:nm,price,brand,qty,image_url:img,upc,usItemId});
          if(root.productInfo)return;
        }
      }
      for(const [k,v] of Object.entries(root)){
        if(skipKeyRe.test(k))continue;
        if(v&&typeof v==='object')extractFromObj(v,out,seen);
      }
    };
    const scrapeDomPrices=doc=>{
      const priceByName=new Map(),usIdByName=new Map();
      doc.querySelectorAll('a[href*="/ip/"]').forEach(a=>{
        const nm=(a.innerText||a.textContent||'').replace(/\s+/g,' ').trim();
        if(!nm||nm.length<3)return;
        const nk=norm(nm);
        const uId=parseIpId(a.getAttribute('href'));
        if(uId&&!usIdByName.has(nk))usIdByName.set(nk,uId);
        let p=a.parentElement;
        for(let i=0;i<5&&p;i++){
          const txt=p.innerText||p.textContent||'';
          const pm=txt.match(/\$\s*(\d{1,3}(?:,\d{3})*\.\d{2})/);
          if(pm&&txt.length<450){
            const qm=txt.match(/\bQty\s*:?\s*(\d+)/i);
            const q=qm?Math.max(1,parseInt(qm[1],10)||1):1;
            const v=parseFloat(pm[1].replace(/,/g,''));
            if(v>0)priceByName.set(nk,q>1?Math.round((v/q)*100)/100:v);
            break;
          }
          p=p.parentElement;
        }
      });
      return {priceByName,usIdByName};
    };
    const scrapeDomCards=()=>{
      const found=[],seenCards=new Set();
      document.querySelectorAll('a[href*="/ip/"]').forEach(a=>{
        let card=a.closest('[data-testid*="item"],[data-item-id],li,article,section');
        if(!card){
          let p=a.parentElement;
          for(let i=0;i<5&&p;i++){
            if(/\$\d/.test(p.innerText||'')&&p.querySelector('img')){card=p;break;}
            p=p.parentElement;
          }
          card=card||a.parentElement;
        }
        if(!card||seenCards.has(card))return;seenCards.add(card);
        const titleEl=card.querySelector('[data-automation-id="product-title"],[data-testid*="title"]')||a;
        const name=(titleEl.innerText||titleEl.textContent||'').replace(/\s+/g,' ').trim();
        if(!name||name.length<2||/\*{4,}/.test(name))return;
        const txt=card.innerText||'';
        const pm=txt.match(/\$\d{1,3}(?:,\d{3})*\.\d{2}/);
        const cm=txt.match(/(?:bought|purchased|ordered)\s*(\d+)\s*times?/i);
        const img=(card.querySelector('img[src*="walmartimages.com"]')||card.querySelector('img'))?.src||'';
        const usItemId=parseIpId(a.getAttribute('href'));
        found.push({name,price:pm?parsePrice(pm[0]):0,brand:inferBrand(name),qty:cm?parseInt(cm[1],10)||1:1,image_url:img,upc:'',usItemId});
      });
      return found;
    };
    const scanOrderListDoc=(doc,idSet,isLive)=>{
      const before=idSet.size;
      doc.querySelectorAll('a[href*="/orders/"]').forEach(a=>{
        const m=(a.getAttribute('href')||'').match(/\/orders\/([0-9-]{8,})/);
        if(m)addOrderId(m[1],idSet);
      });
      collectOrderIds(getNextData(doc),idSet,new Set(),0);
      if(isLive){
        doc.querySelectorAll('button,a,[role="button"],[data-testid*="order"],[data-automation-id*="order"]').forEach(el=>{
          const t=(el.innerText||el.textContent||'').trim();
          if(/view\s+details|order\s+details|see\s+details/i.test(t)||el.matches('[data-testid*="order"],[data-automation-id*="order"]')){
            scanReactOrderIds(el,idSet);
          }
        });
      }
      const bodyTxt=(doc.body&&(doc.body.innerText||doc.body.textContent))||'';
      const tms=bodyTxt.match(/\b2000\d{10,16}\b/g)||[];
      tms.forEach(id=>addOrderId(id,idSet));
      return idSet.size-before;
    };
    const fetchIpDetails=async uId=>{
      const res=await fetchWithAbort('/ip/'+encodeURIComponent(uId));
      if(!res||!res.ok)return null;
      const pdoc=new DOMParser().parseFromString(await res.text(),'text/html');
      const nd=getNextData(pdoc);
      const d=nd?.props?.pageProps?.initialData?.data||{};
      const prod=d.product||{};
      const idml=d.idml||{};
      const pName=String(prod.name||prod.productName||prod.title||'').trim();
      const ipPi=prod.priceInfo||{};
      const livePrice=parsePrice(ipPi.currentPrice&&ipPi.currentPrice.price)
        ||parsePrice(ipPi.currentPrice)
        ||parsePrice(ipPi.unitPrice&&ipPi.unitPrice.price)
        ||parsePrice(ipPi.unitPrice)
        ||parsePrice(prod.price)
        ||parsePrice(d.priceInfo&&d.priceInfo.currentPrice)
        ||parsePrice((pdoc.querySelector('[itemprop="price"],[data-testid="price-wrap"]')||{}).textContent);
      const rawCatPath=Array.isArray(prod.category?.path)?prod.category.path:(Array.isArray(idml.category?.path)?idml.category.path:[]);
      const deptPath=rawCatPath.map(x=>String(x?.name||'').trim()).filter(Boolean);
      const ing=stripHtml(idml.ingredients?.ingredients?.value||idml.ingredients?.value||'');
      const specPairs=[];
      collectSpecs(idml.specifications,specPairs,new Set());
      collectSpecs(idml.specificationsV2,specPairs,new Set());
      collectSpecs(prod.specifications,specPairs,new Set());
      const specsText=specPairs.map(p=>p.k+': '+p.v).join(' | ');
      const descText=[pName,stripHtml(prod.shortDescription||idml.shortDescription||''),stripHtml(prod.longDescription||idml.longDescription||''),specsText].filter(Boolean).join(' ');
      const upcDigits=String(prod.upc||prod.gtin||'').replace(/\D/g,'');
      const pImg=String(prod.imageInfo?.thumbnailUrl||prod.imageInfo?.allImages?.[0]?.url||'').trim();
      return {
        name:pName,
        price:livePrice,
        brand:String(prod.brand||'').trim(),
        upc:/^\d{8,14}$/.test(upcDigits)?upcDigits:'',
        department_path:deptPath,
        department:deptPath.join(' > '),
        ingredients:ing,
        allergens:extractAllergens(ing,specPairs),
        nutrient_claims:extractClaims(descText,specPairs),
        image_url:pImg
      };
    };

    const runSync=async mode=>{
      if(running)return;
      stopRequested=false;
      lastPayloadObj=null;
      elDl.style.display='none';
      setRunningUi(true);
      setStatus(mode==='quick'?'Scanning Page 1 Walmart orders...':'Scanning up to 10 pages of Walmart orders...','#bae6fd',4);

      const map=new Map();
      const refreshMap=new Map();
      let ordersScanned=0;

      const merge=(it,perOrder)=>{
        const k=norm(it.name);if(!k)return;
        const cur=map.get(k)||{name:it.name,price:0,brand:'',count:0,image_url:'',upc:'',usItemId:'',department:'',department_path:[],ingredients:'',allergens:[],nutrient_claims:[]};
        if(perOrder&&perOrder.has(k)){
          if(it.price>0&&(!cur.price||it.price<cur.price))cur.price=it.price;
          if(it.brand&&!cur.brand)cur.brand=it.brand;
          if(it.image_url&&!cur.image_url)cur.image_url=it.image_url;
          if(it.upc&&!cur.upc)cur.upc=it.upc;
          if(it.usItemId&&!cur.usItemId)cur.usItemId=it.usItemId;
          map.set(k,cur);return;
        }
        if(perOrder)perOrder.add(k);
        cur.count+=Math.max(1,it.qty||1);
        if(it.price>0&&(!cur.price||it.price<cur.price))cur.price=it.price;
        if(it.brand&&!cur.brand)cur.brand=it.brand;
        if(it.image_url&&!cur.image_url)cur.image_url=it.image_url;
        if(it.upc&&!cur.upc)cur.upc=it.upc;
        if(it.usItemId&&!cur.usItemId)cur.usItemId=it.usItemId;
        map.set(k,cur);
      };

      try{
        const path=location.pathname||'';
        const curM=path.match(/\/orders\/([0-9-]{8,})/);
        const idSet=new Set();
        if(curM)addOrderId(curM[1],idSet);

        if(path.includes('/orders')&&!curM){
          scanOrderListDoc(document,idSet,true);
          if(mode==='full'){
            const isEnabledBtn=el=>{
              if(!el||el.disabled)return false;
              if(el.getAttribute('aria-disabled')==='true')return false;
              if(/\bdisabled\b/i.test(el.className||''))return false;
              if(el.closest('[class*="carousel" i],[data-testid*="carousel" i]'))return false;
              const aria=el.getAttribute('aria-label')||'';
              if(/\b(?:slide|carousel|previous|prev)\b/i.test(aria))return false;
              if(el.offsetParent===null&&getComputedStyle(el).position!=='fixed')return false;
              return true;
            };
            const findNextBtn=()=>{
              const sels=['button[data-testid="NextPage"]','a[data-testid="NextPage"]','button[aria-label*="Next"]','a[aria-label*="Next"]','[data-automation-id="next-page"]'];
              for(const sel of sels){for(const el of document.querySelectorAll(sel)){if(isEnabledBtn(el))return el;}}
              for(const el of document.querySelectorAll('button,a,[role="button"]')){
                if(!isEnabledBtn(el))continue;
                const txt=(el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
                if(/^(?:next(?:\s*page)?|load\s*more|show\s*more|see\s*more|view\s*more)$/i.test(txt))return el;
              }
              return null;
            };
            for(let pg=2;pg<=10&&idSet.size<100&&!stopRequested;pg++){
              const nextBtn=findNextBtn();
              if(!nextBtn)break;
              setStatus('Scanning orders page '+pg+'/10 ('+idSet.size+' orders)...','#bae6fd',6);
              const prevSig=Array.from(document.querySelectorAll('a[href*="/orders/"],button')).slice(0,30).map(x=>(x.innerText||'').trim()).join('|');
              const beforeSz=idSet.size;
              try{nextBtn.scrollIntoView({block:'center',behavior:'instant'});}catch(_){}
              nextBtn.click();
              let changed=false;
              for(let w=0;w<16&&!stopRequested;w++){
                await sleep(300);
                scanOrderListDoc(document,idSet,true);
                const curSig=Array.from(document.querySelectorAll('a[href*="/orders/"],button')).slice(0,30).map(x=>(x.innerText||'').trim()).join('|');
                if(idSet.size>beforeSz||curSig!==prevSig){
                  changed=true;await sleep(450);scanOrderListDoc(document,idSet,true);break;
                }
              }
              if(!changed&&idSet.size===beforeSz)break;
            }
          }
        }else{
          const maxPages=mode==='full'?10:1;
          for(let pg=1;pg<=maxPages&&idSet.size<100&&!stopRequested;pg++){
            try{
              const url=pg===1?'/orders':'/orders?page='+pg;
              const oRes=await fetchWithAbort(url);
              if(!oRes||!oRes.ok)break;
              const oDoc=new DOMParser().parseFromString(await oRes.text(),'text/html');
              const added=scanOrderListDoc(oDoc,idSet,false);
              if(pg>1&&added===0)break;
            }catch(_){break;}
            if(pg<maxPages&&!stopRequested)await sleep(300);
          }
        }

        const maxOrders=mode==='quick'?20:100;
        const ids=Array.from(idSet).slice(0,maxOrders);
        for(let i=0;i<ids.length&&!stopRequested;i++){
          const oid=ids[i];
          setStatus('Fetching order '+(i+1)+'/'+ids.length+'...','#bae6fd',10+(25*(i+1)/Math.max(1,ids.length)));
          try{
            const res=await fetchWithAbort('/orders/'+encodeURIComponent(oid));
            if(res&&res.ok){
              const doc=new DOMParser().parseFromString(await res.text(),'text/html');
              const nd=getNextData(doc);
              const items=[];extractFromObj(nd,items,new Set());
              const domScraped=scrapeDomPrices(doc);
              items.forEach(it=>{
                const nk=norm(it.name);
                if(!it.price){const dp=domScraped.priceByName.get(nk);if(dp>0)it.price=dp;}
                if(!it.usItemId){const uId=domScraped.usIdByName.get(nk);if(uId)it.usItemId=uId;}
              });
              const perOrder=new Set();
              items.forEach(it=>merge(it,perOrder));
              ordersScanned++;
            }
          }catch(_){}
          if(i+1<ids.length&&!stopRequested)await sleep(380);
        }

        if((map.size===0||path.includes('/my-items'))&&!stopRequested){
          const ndItems=[];extractFromObj(getNextData(document),ndItems,new Set());
          ndItems.forEach(it=>merge(it,null));
          scrapeDomCards().forEach(it=>merge(it,null));
        }

        if(mode==='quick'&&!connected&&haWin&&!haWin.closed&&!stopRequested){
          for(let w=0;w<10&&!connected&&!stopRequested;w++)await sleep(150);
        }

        const orderItemsByUid=new Map();
        const orderEnrichList=[];
        for(const it of map.values()){
          if(it.usItemId){
            orderEnrichList.push(it);
            if(!orderItemsByUid.has(it.usItemId))orderItemsByUid.set(it.usItemId,[]);
            orderItemsByUid.get(it.usItemId).push(it);
          }
        }

        const ipQueue=[];
        const queuedUid=new Set();
        for(const it of orderEnrichList){
          if(it.usItemId&&!queuedUid.has(it.usItemId)){
            queuedUid.add(it.usItemId);
            ipQueue.push({uId:it.usItemId,fromOrder:true,label:it.name});
          }
        }
        if(mode==='quick'&&savedIds.length){
          for(const uId of savedIds){
            if(uId&&!queuedUid.has(uId)){
              queuedUid.add(uId);
              ipQueue.push({uId,fromOrder:false,label:''});
            }
          }
        }

        const ipCache=new Map();
        for(let i=0;i<ipQueue.length&&!stopRequested;i++){
          const q=ipQueue[i];
          const shortLbl=q.label?': '+q.label.slice(0,28):'';
          const pct=35+(63*(i+1)/Math.max(1,ipQueue.length));
          setStatus((mode==='quick'?'Refreshing ':'Enriching ')+(i+1)+'/'+ipQueue.length+shortLbl+'...','#bae6fd',pct);
          try{
            let p=ipCache.get(q.uId);
            if(!p){
              p=await fetchIpDetails(q.uId);
              if(p)ipCache.set(q.uId,p);
            }
            if(p){
              const matchedOrderItems=orderItemsByUid.get(q.uId)||[];
              const pNorm=p.name?norm(p.name):'';
              if(matchedOrderItems.length){
                for(const item of matchedOrderItems){
                  if(p.price>0)item.price=p.price;
                  item.brand=p.brand||item.brand||inferBrand(item.name);
                  if(p.upc)item.upc=p.upc;
                  if(p.department_path.length){item.department_path=p.department_path;item.department=p.department;}
                  if(p.ingredients)item.ingredients=p.ingredients;
                  if(p.allergens.length)item.allergens=p.allergens;
                  if(p.nutrient_claims.length)item.nutrient_claims=p.nutrient_claims;
                  if(p.image_url&&!item.image_url)item.image_url=p.image_url;
                }
              }else if(pNorm&&map.has(pNorm)){
                const item=map.get(pNorm);
                if(p.price>0)item.price=p.price;
                if(!item.usItemId)item.usItemId=q.uId;
                item.brand=p.brand||item.brand||inferBrand(item.name);
                if(p.upc)item.upc=p.upc;
                if(p.department_path.length){item.department_path=p.department_path;item.department=p.department;}
                if(p.ingredients)item.ingredients=p.ingredients;
                if(p.allergens.length)item.allergens=p.allergens;
                if(p.nutrient_claims.length)item.nutrient_claims=p.nutrient_claims;
                if(p.image_url&&!item.image_url)item.image_url=p.image_url;
              }else if(!q.fromOrder&&p.name&&(p.price>0||p.brand||p.department||p.ingredients||p.nutrient_claims.length)){
                refreshMap.set(q.uId,{
                  name:p.name,
                  price:p.price,
                  brand:p.brand||inferBrand(p.name),
                  count:0,
                  price_refresh_only:true,
                  image_url:p.image_url,
                  upc:p.upc,
                  usItemId:q.uId,
                  department:p.department,
                  department_path:p.department_path,
                  ingredients:p.ingredients,
                  allergens:p.allergens,
                  nutrient_claims:p.nutrient_claims
                });
              }
            }
          }catch(_){}
          if(i+1<ipQueue.length&&!stopRequested)await sleep(380);
        }

        const orderItems=Array.from(map.values()).sort((a,b)=>(b.count-a.count)||a.name.localeCompare(b.name));
        const refreshItems=Array.from(refreshMap.values()).sort((a,b)=>a.name.localeCompare(b.name));
        const allItems=orderItems.concat(refreshItems);
        allItems.forEach(it=>{
          if(!it.brand)it.brand=inferBrand(it.name);
          if(!it.nutrient_claims||!it.nutrient_claims.length)it.nutrient_claims=extractClaims(it.name,[]);
        });
        if(!allItems.length){
          setStatus(stopRequested?'Stopped \u2014 0 items captured yet.':'No items found to send.','#fde68a',100);
          return;
        }
        sendToHa({source:'walmart',mode,exported_at:new Date().toISOString(),orders_scanned:ordersScanned,items:allItems},'walmart_history.json');
      }catch(err){
        setStatus('\u26a0\ufe0f Sync error: '+(err&&err.message?err.message:'failed'),'#fca5a5',100);
      }finally{
        setRunningUi(false);
      }
    };
    elQuick.addEventListener('click',()=>runSync('quick'));
    elFull.addEventListener('click',()=>runSync('full'));
  }else{
    const badNameRe=/^(?:orders?|my\s*items|my\s*account|account|cart|home|shop|browse|departments?|weekly\s*ad|savings?|coupons?|sign\s*in|log\s*in|register|help|support|returns?|track\s*package|view\s*(?:order|details|receipt)|order\s*details|see\s*details|buy\s*again|reorder|add\s*to\s*cart|remove|save\s*for\s*later|subtotal|estimated\s*total|order\s*total|sales?\s*tax|tax|delivery\s*fee|service\s*fee|shipping|tip|total|skip\s*to|learn\s*more|sort\s*by|filter|privacy\s*policy)$/i;
    const cleanItemName=s=>stripHtml(s).replace(/\s+/g,' ').trim();
    const validName=nm=>nm&&nm.length>=3&&nm.length<=170&&!/^\$?\d+(?:\.\d+)?$/.test(nm)&&!/\*{4,}/.test(nm)&&!badNameRe.test(nm);
    const extractUpc=v=>{
      const d=String(v||'').replace(/\D/g,'');
      return /^\d{8,14}$/.test(d)?d:'';
    };
    const walkGenericJson=(root,out,seen,d=0)=>{
      if(!root||typeof root!=='object'||d>10)return;
      if(seen.has(root))return;seen.add(root);
      if(Array.isArray(root)){for(const x of root)walkGenericJson(x,out,seen,d+1);return;}
      const desc=root.item&&root.item.product_description?root.item.product_description:(root.product_description||{});
      const pr=root.price&&typeof root.price==='object'?root.price:root;
      const enr=root.item&&root.item.enrichment?root.item.enrichment:(root.enrichment||{});
      const rawNm=desc.title||root.name||root.productName||root.title||root.description||'';
      const nm=cleanItemName(rawNm);
      const priceVal=parsePrice(pr.current_retail)||parsePrice(pr.formatted_current_price)||parsePrice(pr.reg_retail)||parsePrice(root.price)||parsePrice(root.unitPrice)||parsePrice(root.offers)||parsePrice(root.linePrice);
      const imgCand=enr.images?.primary_image_url||root.image_url||root.imageUrl||root.thumbnailUrl||(Array.isArray(root.image)?root.image[0]:root.image)||'';
      const rawImg=(imgCand&&typeof imgCand==='object')?(imgCand.url||imgCand.contentUrl||''):imgCand;
      const rawUrl=enr.buy_url||root.product_url||root.canonicalUrl||root.url||root.link||'';
      const upc=extractUpc(root.upc||root.gtin||root.gtin13||root.gtin12||root.item?.primary_barcode||root.barcode);
      const hasProdSig=Boolean(priceVal>0||upc||root.tcin||root.sku||root.gtin||root.productId||root.item?.tcin||/\/(?:p|product|products)\//i.test(String(rawUrl)));
      if(validName(nm)&&hasProdSig&&!/^https?:\/\//i.test(nm)){
        const qty=Math.max(1,Math.min(99,parseInt(root.quantity||root.qty||root.orderedQuantity||1,10)||1));
        const rawBrand=String((root.brand&&typeof root.brand==='object'?root.brand.name:root.brand)||root.brandName||root.item?.product_brand?.brand||'').trim();
        out.push({
          name:nm,
          price:priceVal,
          brand:rawBrand||inferBrand(nm),
          count:qty,
          image_url:absUrl(rawImg),
          upc,
          product_url:absUrl(rawUrl),
          nutrient_claims:extractClaims(nm,[])
        });
      }
      for(const [k,v] of Object.entries(root)){
        if(skipKeyRe.test(k))continue;
        if(v&&typeof v==='object')walkGenericJson(v,out,seen,d+1);
      }
    };
    const extractStructuredDoc=(doc,baseUrl)=>{
      const out=[];
      const nd=getNextData(doc);
      if(nd&&Object.keys(nd).length)walkGenericJson(nd,out,new Set(),0);
      doc.querySelectorAll('script[type="application/ld+json"]').forEach(sc=>{
        try{walkGenericJson(JSON.parse(sc.textContent||'{}'),out,new Set(),0);}catch(_){}
      });
      if(doc===document){
        try{if(window.__TGT_DATA__)walkGenericJson(window.__TGT_DATA__,out,new Set(),0);}catch(_){}
        try{if(window.__INITIAL_STATE__)walkGenericJson(window.__INITIAL_STATE__,out,new Set(),0);}catch(_){}
      }else{
        doc.querySelectorAll('script').forEach(sc=>{
          const tx=sc.textContent||'';
          if(tx.indexOf('__TGT_DATA__')!==-1){
            const jm=tx.match(/__TGT_DATA__\s*=\s*JSON\.parse\("((?:\\.|[^"\\])*)"\)/);
            if(jm){
              try{walkGenericJson(JSON.parse(JSON.parse('"'+jm[1]+'"')),out,new Set(),0);}catch(_){}
            }else{
              const om=tx.match(/__TGT_DATA__\s*=\s*(\{[\s\S]*\})\s*;?\s*$/m);
              if(om){try{walkGenericJson(JSON.parse(om[1]),out,new Set(),0);}catch(_){}}
            }
          }
        });
      }
      const seenCards=new Set();
      const cardSel='a[href*="/products/"],a[href*="/p/"],a[href*="/product/"],[data-testid*="product"],[data-testid*="item"],[data-testid*="order"],[data-test*="product"],[data-test*="order"],[data-test*="cart"],.product-card,.order-item,tr';
      doc.querySelectorAll(cardSel).forEach(el=>{
        if(el.tagName==='TR'){
          const rTxt=(el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
          if(rTxt.length<8||rTxt.length>380)return;
          const pm=rTxt.match(/\$\s*(\d{1,3}(?:,\d{3})*\.\d{2})/);
          if(!pm||/(?:subtotal|estimated\s*total|order\s*total|sales?\s*tax|delivery\s*fee|service\s*fee|shipping\s*fee)/i.test(rTxt))return;
          if(seenCards.has(el))return;seenCards.add(el);
          const link=el.querySelector('a[href*="/p/"],a[href*="/product"],a[href]');
          const firstCell=el.querySelector('td');
          const rawNm=(link&&(link.innerText||link.textContent))||(firstCell&&(firstCell.innerText||firstCell.textContent))||rTxt.replace(/\$\s*\d[\d,.]*/g,'');
          const nm=cleanItemName(rawNm);
          if(!validName(nm))return;
          const qm=rTxt.match(/\bqty\s*:?\s*(\d+)\b/i);
          const imgEl=el.querySelector('img');
          const imgU=imgEl?absUrl(imgEl.getAttribute('src')||imgEl.getAttribute('data-src')||''):'';
          out.push({
            name:nm,
            price:parsePrice(pm[0]),
            brand:inferBrand(nm),
            count:qm?Math.max(1,Math.min(99,parseInt(qm[1],10)||1)):1,
            image_url:/\.svg(?:$|\?)/i.test(imgU)?'':imgU,
            upc:extractUpc(el.getAttribute('data-upc')||''),
            product_url:link?absUrl(link.getAttribute('href')):absUrl(baseUrl),
            nutrient_claims:extractClaims(nm,[])
          });
          return;
        }
        let card=el.closest('[data-testid*="product"],[data-testid*="item"],[data-test*="product"],[data-test*="item"],.product-card,.order-item,article,li');
        if(!card){
          let p=el.parentElement;
          for(let i=0;i<4&&p;i++){
            const pt=p.innerText||p.textContent||'';
            if(/\$\d/.test(pt)&&pt.length<650){card=p;break;}
            p=p.parentElement;
          }
          card=card||el;
        }
        if(!card||seenCards.has(card))return;seenCards.add(card);
        const titleEl=card.querySelector('[data-testid*="title"],[data-test*="title"],[data-testid*="name"],[class*="ProductTitle" i],[class*="productName" i],[class*="title" i],h2,h3,h4,a[href*="/products/"],a[href*="/p/"],a[href*="/product/"]')||el;
        const nm=cleanItemName(titleEl.innerText||titleEl.textContent||'');
        if(!validName(nm))return;
        const txt=(card.innerText||card.textContent||'').replace(/\s+/g,' ').trim();
        if(txt.length>800)return;
        const pm=txt.match(/\$\s*(\d{1,3}(?:,\d{3})*\.\d{2})/);
        const cm=txt.match(/\b(?:bought|purchased|ordered)\s*(\d+)\s*times?\b/i)||txt.match(/\bqty\s*:?\s*(\d+)\b/i);
        const imgEl=card.querySelector('img[src*="scene7.com"],img[src*="albertsons"],img[src*="hannaford"],img[src*="bjs"],img[src*="costco"],img[src*="aldi"],img[src*="instacart"],img');
        let rawImg='';
        if(imgEl){
          rawImg=imgEl.getAttribute('src')||imgEl.getAttribute('data-src')||'';
          if(!rawImg&&imgEl.getAttribute('srcset'))rawImg=imgEl.getAttribute('srcset').split(',')[0].trim().split(/\s+/)[0];
        }
        const imgU=absUrl(rawImg);
        const linkEl=el.tagName==='A'?el:card.querySelector('a[href*="/products/"],a[href*="/p/"],a[href*="/product/"],a[href]');
        const pUrl=linkEl?absUrl(linkEl.getAttribute('href')):absUrl(baseUrl);
        out.push({
          name:nm,
          price:pm?parsePrice(pm[0]):0,
          brand:inferBrand(nm),
          count:cm?Math.max(1,Math.min(99,parseInt(cm[1],10)||1)):1,
          image_url:/\.svg(?:$|\?)/i.test(imgU)?'':imgU,
          upc:extractUpc(card.getAttribute('data-upc')||el.getAttribute('data-upc')||''),
          product_url:pUrl,
          nutrient_claims:extractClaims(nm,[])
        });
      });
      return out;
    };
    const mergeInto=(items,map,perOrder)=>{
      for(const it of items){
        const k=norm(it.name);if(!k)continue;
        const cur=map.get(k)||{name:it.name,price:0,brand:'',count:0,image_url:'',upc:'',product_url:'',nutrient_claims:[]};
        if(perOrder&&perOrder.has(k)){
          if(it.price>0&&(!cur.price||it.price<cur.price))cur.price=it.price;
          if(it.brand&&!cur.brand)cur.brand=it.brand;
          if(it.image_url&&!cur.image_url)cur.image_url=it.image_url;
          if(it.upc&&!cur.upc)cur.upc=it.upc;
          if(it.product_url&&!cur.product_url)cur.product_url=it.product_url;
          if(it.nutrient_claims&&it.nutrient_claims.length&&!cur.nutrient_claims.length)cur.nutrient_claims=it.nutrient_claims;
          map.set(k,cur);continue;
        }
        if(perOrder)perOrder.add(k);
        cur.count+=Math.max(1,it.count||1);
        if(it.price>0&&(!cur.price||it.price<cur.price))cur.price=it.price;
        if(it.brand&&!cur.brand)cur.brand=it.brand;
        if(it.image_url&&!cur.image_url)cur.image_url=it.image_url;
        if(it.upc&&!cur.upc)cur.upc=it.upc;
        if(it.product_url&&!cur.product_url)cur.product_url=it.product_url;
        if(it.nutrient_claims&&it.nutrient_claims.length&&!cur.nutrient_claims.length)cur.nutrient_claims=it.nutrient_claims;
        map.set(k,cur);
      }
    };
    const getCleanPageText=()=>((document.body&&document.body.innerText)||'').replace(/\n{3,}/g,'\n\n').trim().slice(0,28000);

    const runExtract=async()=>{
      if(running)return;
      stopRequested=false;lastPayloadObj=null;elDl.style.display='none';
      setRunningUi(true);
      setStatus('Scanning '+storeMeta.name+' page...','#bae6fd',8);
      const map=new Map();
      let ordersScanned=0;
      try{
        if(storeId==='target'&&/\/orders/i.test(location.pathname||'')){
          const orderLinks=[],seenOrd=new Set();
          document.querySelectorAll('a[href*="/orders/"]').forEach(a=>{
            const href=a.getAttribute('href')||'';
            const m=href.match(/(\/orders\/[A-Za-z0-9_-]{6,})/);
            if(m&&!/\/orders\/(?:returns|cancel|track|help|status|guest)/i.test(m[1])){
              const u=m[1];
              if(!seenOrd.has(u)&&u!==location.pathname){seenOrd.add(u);orderLinks.push(u);}
            }
          });
          const targets=orderLinks.slice(0,12);
          for(let i=0;i<targets.length&&!stopRequested;i++){
            setStatus('Fetching Target order '+(i+1)+'/'+targets.length+'...','#bae6fd',12+70*(i+1)/targets.length);
            try{
              const res=await fetchWithAbort(targets[i]);
              if(res&&res.ok){
                const oDoc=new DOMParser().parseFromString(await res.text(),'text/html');
                mergeInto(extractStructuredDoc(oDoc,location.origin+targets[i]),map,new Set());
                ordersScanned++;
              }
            }catch(_){}
            if(i+1<targets.length&&!stopRequested)await sleep(340);
          }
        }
        if(!stopRequested){
          setStatus('Extracting structured products on page...','#bae6fd',88);
          mergeInto(extractStructuredDoc(document,location.href),map,map.size?new Set():null);
        }
        const items=Array.from(map.values()).sort((a,b)=>(b.count-a.count)||a.name.localeCompare(b.name));
        items.forEach(it=>{
          if(!it.brand)it.brand=inferBrand(it.name);
          if(!it.nutrient_claims||!it.nutrient_claims.length)it.nutrient_claims=extractClaims(it.name,[]);
        });
        if(items.length<2&&!stopRequested){
          const txt=getCleanPageText();
          if(txt.length>=25){
            setStatus('Few cards found \u2014 sending page text for HA AI parse...','#bae6fd',96);
            sendToHa({source:storeId,mode:'raw_text',exported_at:new Date().toISOString(),page_url:location.href,items:[],raw_text:txt},storeId+'_page_text.json');
            return;
          }
        }
        if(!items.length){
          setStatus(stopRequested?'Stopped \u2014 0 items captured.':'No products or receipt text found on this page.','#fde68a',100);
          return;
        }
        sendToHa({source:storeId,mode:'extract',exported_at:new Date().toISOString(),orders_scanned:ordersScanned,items},storeId+'_history.json');
      }catch(err){
        setStatus('\u26a0\ufe0f Extract error: '+(err&&err.message?err.message:'failed'),'#fca5a5',100);
      }finally{
        setRunningUi(false);
      }
    };

    const runPriceCheck=async()=>{
      if(running)return;
      stopRequested=false;lastPayloadObj=null;elDl.style.display='none';
      setRunningUi(true);
      setStatus('Connecting to Home Assistant catalog...','#bae6fd',5);
      try{
        if(!connected&&haWin&&!haWin.closed&&!stopRequested){
          for(let w=0;w<12&&!connected&&!stopRequested;w++)await sleep(140);
        }
        const queue=topItems.slice(0,30);
        if(!queue.length){
          const curItems=extractStructuredDoc(document,location.href).filter(x=>x.price>0);
          if(curItems.length){
            const uniq=new Map();
            mergeInto(curItems,uniq,null);
            const fallback=Array.from(uniq.values()).map(x=>({name:x.name,price:x.price,brand:x.brand,count:0,price_refresh_only:true,image_url:x.image_url,upc:x.upc,product_url:x.product_url,nutrient_claims:x.nutrient_claims}));
            sendToHa({source:storeId,mode:'price_check',price_refresh_only:true,exported_at:new Date().toISOString(),items:fallback},storeId+'_prices.json');
          }else{
            setStatus('No saved catalog from HA yet \u2014 open a search/product page or wait for HA connection.','#fde68a',100);
          }
          return;
        }
        const stopWords=new Set(['the','and','for','with','from','oz','fl','lb','lbs','ct','pk','pack','bag','box','can','jar','bottle']);
        const toksOf=s=>norm(s).split(' ').filter(w=>w.length>=2&&!stopWords.has(w));
        const cleanQuery=s=>String(s||'').replace(/,?\s*\b\d+(?:\.\d+)?\s*(?:oz|fl\.?\s*oz|lb|lbs|ct|pk|pack|gal|ml|l|g|kg)\b.*$/i,'').replace(/[()]/g,' ').replace(/\s+/g,' ').trim().split(' ').slice(0,5).join(' ');
        const hits=[];
        let ssrResponses=0;
        for(let i=0;i<queue.length&&!stopRequested;i++){
          const item=queue[i];
          const q=cleanQuery(item.name)||item.name;
          setStatus('Checking '+(i+1)+'/'+queue.length+': '+item.name.slice(0,26)+'...','#bae6fd',8+88*(i+1)/queue.length);
          if(!isInstacart){
            try{
              const sUrl=storeMeta.search+encodeURIComponent(q);
              const res=await fetchWithAbort(sUrl);
              if(res&&res.ok){
                const sDoc=new DOMParser().parseFromString(await res.text(),'text/html');
                const found=extractStructuredDoc(sDoc,location.origin+sUrl).filter(x=>x.price>0);
                if(found.length)ssrResponses++;
                const qToks=toksOf(q);
                let best=null,bestScore=0;
                for(const cand of found){
                  const cNorm=norm(cand.name);
                  const cToks=new Set(toksOf(cand.name));
                  let overlap=0;
                  for(const t of qToks){if(cToks.has(t)||cNorm.indexOf(t)!==-1)overlap++;}
                  const score=qToks.length?overlap/qToks.length:0;
                  if(overlap>=Math.min(2,qToks.length)&&score>bestScore){bestScore=score;best=cand;}
                }
                if(best){
                  hits.push({
                    name:item.name,
                    price:best.price,
                    brand:best.brand||item.brand||inferBrand(item.name),
                    count:0,
                    price_refresh_only:true,
                    image_url:best.image_url||'',
                    upc:item.upc||best.upc||'',
                    product_url:best.product_url||'',
                    nutrient_claims:best.nutrient_claims&&best.nutrient_claims.length?best.nutrient_claims:extractClaims(item.name,[])
                  });
                }
              }
            }catch(_){}
          }
          if(i+1<queue.length&&!stopRequested)await sleep(320);
        }
        if(!hits.length&&!stopRequested){
          const vis=extractStructuredDoc(document,location.href).filter(x=>x.price>0);
          if(vis.length){
            const uniq=new Map();
            mergeInto(vis,uniq,null);
            const fallback=Array.from(uniq.values()).map(x=>({name:x.name,price:x.price,brand:x.brand,count:0,price_refresh_only:true,image_url:x.image_url,upc:x.upc,product_url:x.product_url,nutrient_claims:x.nutrient_claims}));
            setStatus('SPA search fallback \u2014 sending '+fallback.length+' visible page prices...','#bae6fd',96);
            sendToHa({source:storeId,mode:'price_check',price_refresh_only:true,exported_at:new Date().toISOString(),items:fallback},storeId+'_prices.json');
            return;
          }
          setStatus(ssrResponses===0?storeMeta.name+' search uses dynamic JS \u2014 browse a category/order page and click Extract or Send Page Text.':'No matching priced items found for your saved list.','#fde68a',100);
          return;
        }
        if(!hits.length){
          setStatus('Stopped \u2014 0 shelf prices matched yet.','#fde68a',100);
          return;
        }
        sendToHa({source:storeId,mode:'price_check',price_refresh_only:true,exported_at:new Date().toISOString(),items:hits},storeId+'_prices.json');
      }catch(err){
        setStatus('\u26a0\ufe0f Price check error: '+(err&&err.message?err.message:'failed'),'#fca5a5',100);
      }finally{
        setRunningUi(false);
      }
    };

    const runSendText=()=>{
      if(running)return;
      lastPayloadObj=null;elDl.style.display='none';
      const txt=getCleanPageText();
      if(txt.length<20){
        setStatus('Not enough visible text on this page to parse.','#fde68a',100);
        return;
      }
      setStatus('Sending '+txt.length+' chars to HA Gemini parser...','#bae6fd',95);
      sendToHa({source:storeId,mode:'raw_text',exported_at:new Date().toISOString(),page_url:location.href,items:[],raw_text:txt},storeId+'_page_text.json');
    };

    if(elExtract)elExtract.addEventListener('click',runExtract);
    if(elPrices)elPrices.addEventListener('click',runPriceCheck);
    if(elText)elText.addEventListener('click',runSendText);
  }
})();`;

// =============================================================================
// Public Frozen Export
// =============================================================================
  window.HubShoppingExtractors = Object.freeze({
    VERSION: VER,
    WALMART_EXTRACTOR_SCRIPT,
    WALMART_BOOKMARKLET_TEMPLATE,
  });
})();

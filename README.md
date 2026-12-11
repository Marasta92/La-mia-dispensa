# La mia scorta

PWA mobile-first per gestire dispensa, freezer e lista della spesa su iPhone.

## Funzioni

- inventario separato tra dispensa e freezer;
- quantità, unità di misura e scadenza facoltativa;
- scansione EAN/UPC/Code 128 tramite fotocamera;
- riconoscimento del prodotto tramite Open Food Facts;
- inserimento manuale come fallback;
- avviso se un prodotto aggiunto alla spesa è già nelle scorte;
- comandi vocali in italiano;
- backup e ripristino JSON;
- installazione come PWA dalla schermata Home;
- dati salvati localmente sul dispositivo.

## Avvio locale

Serve un server HTTP (non aprire direttamente `index.html` come file):

```bash
python3 -m http.server 4173
```

Poi apri `http://localhost:4173`.

## Pubblicazione

Carica l'intera cartella su un hosting statico HTTPS (Netlify, Vercel, GitHub Pages o server equivalente). HTTPS è necessario per fotocamera, microfono e service worker.

Su iPhone: apri l'URL in Safari → Condividi → Aggiungi alla schermata Home.

## Note tecniche

La lettura barcode usa `html5-qrcode` da CDN e, quando disponibile, la Barcode Detection API del browser come fallback. La ricerca del prodotto usa l'API pubblica di Open Food Facts. La gestione base resta disponibile offline dopo il primo caricamento; scansione e riconoscimento richiedono rete al primo uso della libreria e per cercare il prodotto.

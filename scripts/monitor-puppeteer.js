const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const { tableFromIPC } = require('apache-arrow');

// --- CONFIGURATION ---
const today = new Date();
const formattedDate = `${String(today.getDate()).padStart(2, '0')}-${String(today.getMonth() + 1).padStart(2, '0')}-${today.getFullYear()}`;

const CONFIG = {
    // Painel de Saneamento do Prêmio CNJ de Qualidade 2027 (app Streamlit, Art. 12)
    URL: 'https://premio-cnj-de-qualidade.cnj.jus.br/saneamento/',
    DOWNLOAD_DIR: path.join(process.cwd(), 'scripts', 'downloads'),
    XLSX_PATH: path.join(process.cwd(), 'scripts', 'downloads', 'tabela_atual.xlsx'),
    PREV_XLSX_PATH: path.join(process.cwd(), 'scripts', 'downloads', 'prev_tabela.xlsx'),
    DIFF_XLSX_PATH: path.join(process.cwd(), 'scripts', 'downloads', 'Diferencas_CNJ.xlsx'),
    DIFF_TJMT_PATH: path.join(process.cwd(), 'scripts', 'downloads', 'Diferencas_CNJ_TJMT.xlsx'),
    FLAG_FILE: path.resolve(__dirname, 'monitor_flag.txt'),
    GERAL_XLSX_PATH: path.join(process.cwd(), 'scripts', 'downloads', `PrêmioGeral-${formattedDate}.xlsx`),
    TJMT_XLSX_PATH: path.join(process.cwd(), 'scripts', 'downloads', `PrêmioTJMT-${formattedDate}.xlsx`),
    RANKING_HTML_PATH: path.join(process.cwd(), 'scripts', 'downloads', `Ranking_Tribunais_Medios-${formattedDate}.html`),
    RANKING_JSON_PATH: path.join(process.cwd(), 'scripts', 'downloads', 'ranking_data.json'),
    RESUMO_JSON_PATH: path.join(process.cwd(), 'scripts', 'downloads', 'resumo_tjmt.json'),
    TRIBUNAIS_MEDIOS: ['TJSC', 'TJGO', 'TJPE', 'TJDFT', 'TJCE', 'TJMT', 'TJPA', 'TJMA', 'TJES'],
    RAMO: 'Justiça Estadual',
    ARTIGO: 12,
    PAGE_TIMEOUT: 120000,
    KEY_COLUMNS_FOR_DIFF: ['Tribunal', 'Requisito'],
    VALUE_COLUMNS_FOR_DIFF: ['Pontuação', 'Resultado', 'Situação'],
    TJMT_IDENTIFIER: 'TJMT'
};

// Rótulos da matriz "Situação dos tribunais em cada item"
const SITUACOES = {
    atende: 'Atende',
    nao_atende: 'Não atende',
    sem_dados: 'Sem dados',
    nao_se_aplica: 'Não se aplica',
    pendente: 'Pendente'
};

// --- UTILITY FUNCTIONS ---

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toMapByKey(data, keyCols) {
  const map = new Map();
  for (const row of data) {
    const key = keyCols.map(col => row[col]).join('|');
    map.set(key, row);
  }
  return map;
}

function readXlsxSheet(filePath) {
    const workbook = XLSX.readFile(filePath);
    return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
}

function writeXlsxFile(filePath, data, sheetName) {
    const worksheet = XLSX.utils.json_to_sheet(data);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
    XLSX.writeFile(workbook, filePath);
}

// "297.918.016" -> 297918016
function parseNumeroBR(texto) {
    return Number(String(texto).replace(/\./g, ''));
}

// Tabela Arrow (base64) -> array de objetos, com BigInt convertido para Number
function arrowParaLinhas(b64) {
    const tabela = tableFromIPC(Buffer.from(b64, 'base64'));
    const colunas = tabela.schema.fields.map(f => f.name);
    const linhas = [];
    for (let i = 0; i < tabela.numRows; i++) {
        const linha = {};
        for (const col of colunas) {
            const v = tabela.getChild(col).get(i);
            linha[col] = typeof v === 'bigint' ? Number(v) : v;
        }
        linhas.push(linha);
    }
    return { colunas, linhas };
}


// --- PUPPETEER HELPER FUNCTIONS ---

function setupDirectories() {
    if (!fs.existsSync(CONFIG.DOWNLOAD_DIR)) {
        console.log(`Criando diretório de download em: ${CONFIG.DOWNLOAD_DIR}`);
        fs.mkdirSync(CONFIG.DOWNLOAD_DIR, { recursive: true });
    }
}

async function launchBrowserAndPage() {
    console.log('Iniciando o navegador...');
    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1400, height: 900 });
    return { browser, page };
}

/**
 * Abre o painel e lê, direto do app Streamlit, as tabelas que ele recebe (formato Arrow)
 * e o texto da aba Consolidado (cartões dos itens com pontos e exigência).
 */
async function extrairDadosPainel(page) {
    console.log('Navegando para a URL:', CONFIG.URL);
    await page.goto(CONFIG.URL, { waitUntil: 'networkidle2', timeout: CONFIG.PAGE_TIMEOUT });

    console.log('Aguardando as tabelas do painel...');
    await page.waitForFunction(
        () => document.querySelector('[data-testid="stMain"]')?.innerText.includes('Situação dos tribunais em cada item')
            && document.querySelectorAll('[data-testid="stDataFrame"]').length >= 3,
        { timeout: CONFIG.PAGE_TIMEOUT }
    );
    // Espera a quantidade de tabelas parar de crescer
    let anterior = -1;
    for (let i = 0; i < 20; i++) {
        const atual = await page.evaluate(() => document.querySelectorAll('[data-testid="stDataFrame"]').length);
        if (atual === anterior) break;
        anterior = atual;
        await sleep(2000);
    }
    console.log(`${anterior} tabelas carregadas.`);

    console.log('Tirando captura de tela inicial...');
    await page.screenshot({ path: path.join(CONFIG.DOWNLOAD_DIR, 'screenshot_initial_load.png'), fullPage: true });

    return page.evaluate(() => {
        const fiber = el => el[Object.keys(el).find(k => k.startsWith('__reactFiber'))];
        const b64 = u => {
            let s = '';
            for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
            return btoa(s);
        };
        const tabelas = [...document.querySelectorAll('[data-testid="stDataFrame"]')].map(el => {
            let f = fiber(el);
            for (let d = 0; f && d < 10; d++, f = f.return) {
                const dados = f.memoizedProps?.element?.arrowData?.data;
                if (dados) return b64(dados);
            }
            return null;
        }).filter(Boolean);
        return { texto: document.querySelector('[data-testid="stMain"]').innerText, tabelas };
    });
}

/**
 * Monta a tabela longa Tribunal x Item (mesmas colunas da tabela antiga do painel Qlik).
 */
function montarTabela({ texto, tabelas }) {
    const decod = tabelas.map(arrowParaLinhas);

    const pontuacao = decod.find(t => t.colunas.includes('Pontos') && t.colunas.includes('Inciso I'));
    const matriz = decod.find(t => t.colunas.includes('Tribunal') && t.colunas.some(c => /^(I|III|IV)( [a-z]\.\d+)?$/.test(c)));
    const porItem = decod.filter(t => ['Tribunal', 'Percentual', 'Válidos', 'Total', 'Situação'].every(c => t.colunas.includes(c)));
    if (!pontuacao || !matriz) throw new Error('Tabelas "Pontuação por tribunal" ou "Situação dos tribunais" não encontradas no painel.');

    // Cartões dos itens: código, pontos, nome, percentual geral (válidos de total) e exigência
    const reCartao = /(?:^|\n)((?:III|IV|II|I)(?: [a-z]\.\d+)?)\n(\d+) pontos\n([^\n]+)\nPERCENTUAL GERAL\n[^\n]*\n([\d.]+) de ([\d.]+)[^\n]*\nExigência: ([^\n]+)/g;
    const cartoes = [...texto.matchAll(reCartao)].map(m => ({
        codigo: m[1], pontos: Number(m[2]), nome: m[3].trim(),
        validos: parseNumeroBR(m[4]), total: parseNumeroBR(m[5]), exigencia: m[6].trim()
    }));
    const itens = matriz.colunas.filter(c => c !== 'Tribunal');
    const semCartao = itens.filter(c => !cartoes.some(k => k.codigo === c));
    if (semCartao.length) throw new Error(`Itens sem cartão de pontos no painel: ${semCartao.join(', ')}`);

    // Liga cada tabela "Válidos e total de cada tribunal" ao seu item pela soma de válidos/total do cartão
    const tabelaDoItem = {};
    const naoLigadas = [];
    for (const t of porItem) {
        const somaV = t.linhas.reduce((s, r) => s + (Number(r['Válidos']) || 0), 0);
        const somaT = t.linhas.reduce((s, r) => s + (Number(r['Total']) || 0), 0);
        const cartao = cartoes.find(k => k.validos === somaV && k.total === somaT && !tabelaDoItem[k.codigo]);
        if (cartao) tabelaDoItem[cartao.codigo] = t;
        else naoLigadas.push(t);
    }
    // Reserva: liga pela ordem as que sobraram, nos itens com dados ainda sem tabela
    for (const k of cartoes.filter(k => k.total > 0 && !tabelaDoItem[k.codigo])) {
        if (naoLigadas.length) tabelaDoItem[k.codigo] = naoLigadas.shift();
    }
    console.log(`Tabelas por item ligadas: ${Object.keys(tabelaDoItem).length} de ${cartoes.filter(k => k.total > 0).length} itens com dados.`);

    const ramoDe = new Map(pontuacao.linhas.map(r => [r['Tribunal'], r['Ramo']]));
    const pontosSite = new Map(pontuacao.linhas.map(r => [r['Tribunal'], r['Pontos']]));

    // Data em que o CNJ processou os dados ("Dados processados em 09/12/2026")
    const dataDados = (texto.match(/Dados processados em (\d{2}\/\d{2}\/\d{4})/) || [])[1] || '';

    const linhas = [];
    for (const linhaMatriz of matriz.linhas) {
        const tribunal = linhaMatriz['Tribunal'];
        if (ramoDe.get(tribunal) !== CONFIG.RAMO) continue;
        for (const codigo of itens) {
            const cartao = cartoes.find(k => k.codigo === codigo);
            const situacao = linhaMatriz[codigo];
            const detalhe = tabelaDoItem[codigo]?.linhas.find(r => r['Tribunal'] === tribunal);
            const percentual = detalhe?.['Percentual'];
            linhas.push({
                'Tribunal': tribunal,
                'Artigo': CONFIG.ARTIGO,
                'Alínea': codigo.split(' ')[0],
                'Requisito': `${CONFIG.ARTIGO}) ${codigo} - ${cartao.nome}`,
                'Resultado Referência': cartao.exigencia,
                'Valor': cartao.pontos,
                'Resultado': percentual && percentual !== '—' ? percentual : (SITUACOES[situacao] || situacao),
                'Pontuação': situacao === 'atende' ? cartao.pontos : 0,
                'Situação': SITUACOES[situacao] || situacao,
                'Válidos': detalhe?.['Válidos'] ?? '',
                'Inconsistentes': detalhe?.['Inconsistentes'] ?? '',
                'Total': detalhe?.['Total'] ?? '',
                'Dados de': dataDados
            });
        }
    }

    // Conferência: soma dos pontos por item tem de bater com o total do painel
    const somaPorTribunal = new Map();
    for (const r of linhas) somaPorTribunal.set(r['Tribunal'], (somaPorTribunal.get(r['Tribunal']) || 0) + r['Pontuação']);
    const divergentes = [...somaPorTribunal].filter(([t, s]) => s !== pontosSite.get(t));
    if (divergentes.length) {
        console.warn('⚠️ Pontuação calculada diferente da do painel:', divergentes.map(([t, s]) => `${t} ${s} x ${pontosSite.get(t)}`).join('; '));
    } else {
        console.log(`✅ Pontuação conferida com o painel (${somaPorTribunal.size} tribunais).`);
    }

    return linhas;
}


// --- DATA PROCESSING AND COMPARISON FUNCTIONS ---

/**
 * Compares current data with previous data to find differences.
 */
function findDifferences(currentData, previousData) {
    console.log('Comparando dados atuais e anteriores...');
    const differences = [];
    const currentMap = toMapByKey(currentData, CONFIG.KEY_COLUMNS_FOR_DIFF);
    const previousMap = toMapByKey(previousData, CONFIG.KEY_COLUMNS_FOR_DIFF);
    const linhaDif = (ant, atual) => {
        const pontAnt = typeof ant?.['Pontuação'] === 'number' ? ant['Pontuação'] : null;
        const pontAtual = typeof atual?.['Pontuação'] === 'number' ? atual['Pontuação'] : null;
        return {
            'Tribunal (Ant)': ant ? ant['Tribunal'] : 'Não encontrado',
            'Requisito (Ant)': ant ? ant['Requisito'] : 'Não encontrado',
            'Situação (Ant)': ant ? ant['Situação'] : 'Não encontrado',
            'Resultado (Ant)': ant ? ant['Resultado'] : 'Não encontrado',
            'Pontuação (Ant)': ant ? ant['Pontuação'] : 'Não encontrado',
            'Tribunal (Atual)': atual ? atual['Tribunal'] : 'Não encontrado',
            'Requisito (Atual)': atual ? atual['Requisito'] : 'Não encontrado',
            'Situação (Atual)': atual ? atual['Situação'] : 'Não encontrado',
            'Resultado (Atual)': atual ? atual['Resultado'] : 'Não encontrado',
            'Pontuação (Atual)': atual ? atual['Pontuação'] : 'Não encontrado',
            'Diferença': (pontAtual ?? 0) - (pontAnt ?? 0),
        };
    };

    // Alterações e exclusões
    for (const [key, prevRow] of previousMap.entries()) {
        const currentRow = currentMap.get(key);
        if (!currentRow) differences.push(linhaDif(prevRow, null));
        else if (CONFIG.VALUE_COLUMNS_FOR_DIFF.some(col => prevRow[col] !== currentRow[col])) differences.push(linhaDif(prevRow, currentRow));
    }
    // Inclusões
    for (const [key, currentRow] of currentMap.entries()) {
        if (!previousMap.has(key)) differences.push(linhaDif(null, currentRow));
    }
    return differences;
}

/**
 * Handles the case where differences are found: saves reports and updates files.
 */
function handleDetectedDifferences(differences, currentData, previousData) {
    console.log('💾 Diferenças detectadas. Salvando relatórios...');

    writeXlsxFile(CONFIG.DIFF_XLSX_PATH, differences, 'Diferenças');
    console.log(`Relatório de diferenças gerais salvo em: ${CONFIG.DIFF_XLSX_PATH}`);

    const tjmtDifferences = differences.filter(d =>
        d['Tribunal (Ant)'] === CONFIG.TJMT_IDENTIFIER || d['Tribunal (Atual)'] === CONFIG.TJMT_IDENTIFIER
    );
    if (tjmtDifferences.length > 0) {
        writeXlsxFile(CONFIG.DIFF_TJMT_PATH, tjmtDifferences, 'TJMT');
        console.log(`Relatório de diferenças TJMT salvo em: ${CONFIG.DIFF_TJMT_PATH}`);
    } else {
        console.log('Nenhuma diferença específica do TJMT encontrada.');
    }

    fs.copyFileSync(CONFIG.XLSX_PATH, CONFIG.GERAL_XLSX_PATH);
    console.log(`Cópia geral da tabela atual (com data) salva em: ${CONFIG.GERAL_XLSX_PATH}`);

    const tjmtCurrentData = currentData.filter(row => row['Tribunal'] === CONFIG.TJMT_IDENTIFIER);
    if (tjmtCurrentData.length > 0) {
        writeXlsxFile(CONFIG.TJMT_XLSX_PATH, tjmtCurrentData, 'TJMT');
        console.log(`Dados atuais do TJMT (com data) salvos em: ${CONFIG.TJMT_XLSX_PATH}`);
    } else {
        console.log('Nenhum dado do TJMT encontrado na tabela atual para salvar separadamente.');
    }

    fs.copyFileSync(CONFIG.XLSX_PATH, CONFIG.PREV_XLSX_PATH);
    console.log(`Arquivo base para comparação futura atualizado: ${CONFIG.PREV_XLSX_PATH}`);

    fs.writeFileSync(CONFIG.FLAG_FILE, 'HAS_CHANGES=1');
    console.log(`🚩 Arquivo de flag criado/atualizado: ${CONFIG.FLAG_FILE}`);
    const rankingData = generateRankingHtml(currentData, previousData);
    gerarResumoTjmt(tjmtDifferences, currentData, previousData, rankingData);

    console.log('✅ Diferenças detectadas e salvas.');
}

/**
 * Calculates total score per tribunal from dataset.
 */
function calcTotalByTribunal(data) {
    const totals = new Map();
    for (const row of data) {
        const trib = row['Tribunal'];
        const pts = typeof row['Pontuação'] === 'number' ? row['Pontuação'] : 0;
        totals.set(trib, (totals.get(trib) || 0) + pts);
    }
    return totals;
}

/**
 * Generates ranking HTML report for tribunais médios comparing previous vs current scores.
 */
function generateRankingHtml(currentData, previousData) {
    const currentTotals = calcTotalByTribunal(currentData);
    const previousTotals = calcTotalByTribunal(previousData);
    const tribunais = CONFIG.TRIBUNAIS_MEDIOS;

    const rankingData = tribunais.map(trib => {
        const atual = currentTotals.get(trib) || 0;
        const ant = previousTotals.get(trib) || 0;
        return { trib, ant, atual, diff: atual - ant };
    });

    const sorted = [...rankingData].sort((a, b) => b.atual - a.atual);
    const sortedAnt = [...rankingData].sort((a, b) => b.ant - a.ant);
    sorted.forEach((r, i) => { r.rankAtual = i + 1; });
    sortedAnt.forEach((r, i) => { r.rankAnt = i + 1; });
    const rankMap = {};
    sorted.forEach(r => { rankMap[r.trib] = { rankAtual: r.rankAtual }; });
    sortedAnt.forEach(r => { rankMap[r.trib] = { ...rankMap[r.trib], rankAnt: r.rankAnt }; });
    rankingData.forEach(r => {
        r.rankAtual = rankMap[r.trib].rankAtual;
        r.rankAnt = rankMap[r.trib].rankAnt;
        r.rankDiff = r.rankAnt - r.rankAtual;
    });
    rankingData.sort((a, b) => a.rankAtual - b.rankAtual);

    const maxScore = Math.max(...rankingData.map(r => Math.max(r.ant, r.atual, 1)));
    const today = new Date();
    const dateStr = String(today.getDate()).padStart(2,'0') + '/' + String(today.getMonth()+1).padStart(2,'0') + '/' + today.getFullYear();

    const rows = rankingData.map(r => {
        const diffSign = r.diff > 0 ? '+' : '';
        const diffColor = r.diff > 0 ? '#3fb950' : r.diff < 0 ? '#f85149' : '#8b949e';
        const rankMoveIcon = r.rankDiff > 0 ? '&#9650;' : r.rankDiff < 0 ? '&#9660;' : '&mdash;';
        const rankMoveColor = r.rankDiff > 0 ? '#3fb950' : r.rankDiff < 0 ? '#f85149' : '#8b949e';
        const isTJMT = r.trib === 'TJMT';
        const barPct = Math.round((r.atual / maxScore) * 100);
        const barPctAnt = Math.round((r.ant / maxScore) * 100);
        const badge = isTJMT ? ' <span class="badge-tjmt">voce</span>' : '';
        return `<tr class="${isTJMT ? 'highlight' : ''}"><td class="rank">#${r.rankAtual}</td><td class="trib-name">${r.trib}${badge}</td><td class="score-col"><div class="bar-wrap"><div class="bar-bg"><div class="bar-ant" style="width:${barPctAnt}%"></div><div class="bar-atual" style="width:${barPct}%"></div></div><span class="score-val">${r.atual}</span></div></td><td class="prev-score">${r.ant}</td><td class="diff-col" style="color:${diffColor}">${diffSign}${r.diff}</td><td class="rank-move" style="color:${rankMoveColor}">${rankMoveIcon} ${Math.abs(r.rankDiff) > 0 ? Math.abs(r.rankDiff) : ''}</td><td class="prev-rank">#${r.rankAnt}</td></tr>`;
    }).join('');

    const html = '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Ranking Tribunais Medios CNJ</title><link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=DM+Mono:wght@400;500&family=DM+Sans:wght@300;400;500;600&display=swap" rel="stylesheet"><style>:root{--bg:#0d1117;--surface:#161b22;--surface2:#1c2330;--border:#30363d;--text:#e6edf3;--muted:#8b949e;--gain:#3fb950;--loss:#f85149;--accent:#58a6ff;--tjmt:#e3b341}*{box-sizing:border-box;margin:0;padding:0}body{background:var(--bg);color:var(--text);font-family:\'DM Sans\',sans-serif;font-size:14px}body::before{content:\'\';position:fixed;inset:0;background:radial-gradient(ellipse 80% 50% at 20% 10%,rgba(88,166,255,.04) 0%,transparent 60%),radial-gradient(ellipse 60% 40% at 80% 90%,rgba(63,185,80,.03) 0%,transparent 60%);pointer-events:none;z-index:0}.container{max-width:900px;margin:0 auto;padding:48px 24px 80px;position:relative;z-index:1}.header{margin-bottom:40px;border-bottom:1px solid var(--border);padding-bottom:28px}.header-label{font-family:\'DM Mono\',monospace;font-size:11px;letter-spacing:.12em;color:var(--muted);text-transform:uppercase;margin-bottom:8px}.header h1{font-family:\'DM Serif Display\',serif;font-size:32px;font-weight:400;line-height:1.2;margin-bottom:6px}.header h1 span{color:var(--accent);font-style:italic}.header-sub{color:var(--muted);font-size:13px;font-weight:300}table{width:100%;border-collapse:collapse}thead tr{border-bottom:2px solid var(--border)}th{font-family:\'DM Mono\',monospace;font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);padding:10px 14px;text-align:left;font-weight:500}td{padding:12px 14px;border-bottom:1px solid var(--border);vertical-align:middle}tr.highlight{background:rgba(227,179,65,.06)}tr.highlight td{border-bottom-color:rgba(227,179,65,.2)}.rank{font-family:\'DM Serif Display\',serif;font-size:22px;color:var(--muted);width:48px}tr.highlight .rank{color:var(--tjmt)}.trib-name{font-weight:600;font-size:15px;white-space:nowrap}.badge-tjmt{background:rgba(227,179,65,.15);border:1px solid rgba(227,179,65,.4);color:var(--tjmt);font-size:9px;font-family:\'DM Mono\',monospace;padding:1px 7px;border-radius:10px;vertical-align:middle;margin-left:6px;letter-spacing:.05em;text-transform:uppercase}.score-col{width:240px}.bar-wrap{display:flex;align-items:center;gap:10px}.bar-bg{flex:1;height:6px;background:var(--surface2);border-radius:3px;position:relative;overflow:hidden}.bar-ant{position:absolute;top:0;left:0;height:100%;background:var(--border);border-radius:3px}.bar-atual{position:absolute;top:0;left:0;height:100%;background:linear-gradient(90deg,#388bfd,#58a6ff);border-radius:3px}tr.highlight .bar-atual{background:linear-gradient(90deg,#c99a2e,var(--tjmt))}.score-val{font-family:\'DM Serif Display\',serif;font-size:20px;white-space:nowrap;min-width:38px}.prev-score{font-family:\'DM Mono\',monospace;font-size:12px;color:var(--muted)}.diff-col{font-family:\'DM Serif Display\',serif;font-size:18px}.rank-move{font-family:\'DM Mono\',monospace;font-size:12px;white-space:nowrap}.prev-rank{font-family:\'DM Mono\',monospace;font-size:11px;color:var(--muted)}.legend{display:flex;gap:20px;margin-top:24px;padding-top:20px;border-top:1px solid var(--border)}.legend-item{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--muted);font-family:\'DM Mono\',monospace}.legend-bar{width:24px;height:5px;border-radius:2px}.footer{border-top:1px solid var(--border);margin-top:40px;padding-top:20px;display:flex;justify-content:space-between;color:var(--muted);font-size:11px;font-family:\'DM Mono\',monospace}</style></head><body><div class="container"><div class="header"><div class="header-label">Premio CNJ de Qualidade - Tribunais Medios</div><h1>Ranking <span>Comparativo</span></h1><div class="header-sub">Pontuacao anterior vs. atual · 9 tribunais · gerado em ' + dateStr + '</div></div><table><thead><tr><th>Pos.</th><th>Tribunal</th><th>Pontuacao Atual</th><th>Anterior</th><th>&#916; Pts</th><th>Mov.</th><th>Pos. Ant.</th></tr></thead><tbody>' + rows + '</tbody></table><div class="legend"><div class="legend-item"><div class="legend-bar" style="background:#30363d"></div> Pontuacao anterior</div><div class="legend-item"><div class="legend-bar" style="background:#58a6ff"></div> Pontuacao atual</div></div><div class="footer"><span>CNJ · Premio CNJ de Qualidade · Tribunais Medios</span><span>' + dateStr + '</span></div></div></body></html>';

    fs.writeFileSync(CONFIG.RANKING_JSON_PATH, JSON.stringify(rankingData, null, 2), 'utf8');
    console.log('Ranking JSON salvo em: ' + CONFIG.RANKING_JSON_PATH);
    fs.writeFileSync(CONFIG.RANKING_HTML_PATH, html, 'utf8');
    console.log('Ranking HTML de Tribunais Medios salvo em: ' + CONFIG.RANKING_HTML_PATH);
    return rankingData;
}

/**
 * Resumo do TJMT para a mensagem do Telegram: pontuação de/para, itens que ganharam,
 * que perderam e mudanças de percentual sem efeito na pontuação.
 */
function gerarResumoTjmt(tjmtDifferences, currentData, previousData, rankingData) {
    const total = dados => dados.filter(r => r['Tribunal'] === CONFIG.TJMT_IDENTIFIER)
        .reduce((s, r) => s + (Number(r['Pontuação']) || 0), 0);
    const item = d => ({
        item: String(d['Requisito (Atual)'] !== 'Não encontrado' ? d['Requisito (Atual)'] : d['Requisito (Ant)']).replace(/^\d+\)\s*/, ''),
        de: d['Resultado (Ant)'],
        para: d['Resultado (Atual)'],
        pontos: Number(d['Diferença']) || 0
    });
    const tjmt = rankingData.find(r => r.trib === CONFIG.TJMT_IDENTIFIER);
    const resumo = {
        dataAnterior: previousData[0]?.['Dados de'] || '',
        dataAtual: currentData[0]?.['Dados de'] || '',
        pontosAnterior: total(previousData),
        pontosAtual: total(currentData),
        posicaoAnterior: tjmt?.rankAnt,
        posicaoAtual: tjmt?.rankAtual,
        ganhos: tjmtDifferences.map(item).filter(d => d.pontos > 0),
        perdas: tjmtDifferences.map(item).filter(d => d.pontos < 0),
        outras: tjmtDifferences.map(item).filter(d => d.pontos === 0)
    };
    fs.writeFileSync(CONFIG.RESUMO_JSON_PATH, JSON.stringify(resumo, null, 2), 'utf8');
    console.log('Resumo do TJMT salvo em: ' + CONFIG.RESUMO_JSON_PATH);
}


// --- MAIN EXECUTION ---
(async () => {
    let browser;
    try {
        setupDirectories();

        console.log('Verificando arquivo anterior para comparação...');
        let hasPrevFile = fs.existsSync(CONFIG.PREV_XLSX_PATH);
        console.log('Arquivo anterior existe?', hasPrevFile ? 'Sim' : 'Não');

        const { browser: b, page } = await launchBrowserAndPage();
        browser = b;

        const dadosPainel = await extrairDadosPainel(page);
        const currentData = montarTabela(dadosPainel);
        console.log(`Tabela montada: ${currentData.length} linhas (${CONFIG.RAMO}).`);
        if (currentData.length === 0) throw new Error('Nenhuma linha extraída do painel.');
        writeXlsxFile(CONFIG.XLSX_PATH, currentData, 'Prêmio');

        let previousData = [];
        if (hasPrevFile) {
            previousData = readXlsxSheet(CONFIG.PREV_XLSX_PATH);
            // Base do painel antigo (Qlik, outros requisitos): recomeça a comparação do zero
            const chavesAtuais = new Set(currentData.map(r => r['Requisito']));
            if (!previousData.some(r => chavesAtuais.has(r['Requisito']))) {
                console.log('📥 Arquivo anterior é de outro painel (sem requisitos em comum); será substituído.');
                hasPrevFile = false;
            }
        }

        if (!hasPrevFile) {
            console.log('Salvando tabela atual como base para comparações futuras.');
            fs.copyFileSync(CONFIG.XLSX_PATH, CONFIG.PREV_XLSX_PATH);
        } else {
            const differences = findDifferences(currentData, previousData);
            if (differences.length > 0) {
                handleDetectedDifferences(differences, currentData, previousData);
            } else {
                console.log('✅ Sem diferenças detectadas em comparação com a execução anterior.');
            }
        }
        console.log('🚀 Processo concluído com sucesso.');
        process.exitCode = 0;

    } catch (err) {
        console.error('❌ Erro fatal no script:', err.message);
        console.error(err.stack);
        process.exitCode = 1;
    } finally {
        if (browser) {
            console.log('Fechando o navegador...');
            await browser.close();
        }
        console.log(`Script finalizado com código de saída: ${process.exitCode === undefined ? 0 : process.exitCode}.`);
    }
})();

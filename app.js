/* ==========================================================================
   1. REGISTRO DEL SERVICE WORKER E INSTALACIÓN NATIVA PWA
   ========================================================================== */
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js')
            .then(() => {
                const badge = document.getElementById('pwa-badge');
                if (badge) badge.classList.remove('hidden');
            })
            .catch(err => console.warn('Service Worker registro omitido/fallido:', err));
    });
}

// Captura del evento beforeinstallprompt para botón de instalación nativo
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    document.getElementById('btn-install-desktop').classList.remove('hidden');
    document.getElementById('btn-install-mobile').classList.remove('hidden');
});

async function triggerInstall() {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
        showToast('Aplicación instalada correctamente', 'success');
    }
    deferredPrompt = null;
    document.getElementById('btn-install-desktop').classList.add('hidden');
    document.getElementById('btn-install-mobile').classList.add('hidden');
}
document.getElementById('btn-install-desktop').addEventListener('click', triggerInstall);
document.getElementById('btn-install-mobile').addEventListener('click', triggerInstall);


/* ==========================================================================
   2. ESTADO GLOBAL DE LA APLICACIÓN
   ========================================================================== */
const state = {
    mode: 'disconnected', // 'disconnected' | 'ws' | 'sim'
    ws: null,
    simInterval: null,
    timerInterval: null,
    
    // Telemetría y Control
    currentTemp: null,
    activeSetpoint: 60.0,
    activeHysteresis: 0.5,
    systemEnabled: false,
    heaterOn: false,
    
    // Estadísticas de sesión
    minTemp: Infinity,
    maxTemp: -Infinity,
    heaterActiveSeconds: 0,

    // Historial de gráfica
    history: [], // { timestamp: number, timeStr: string, temp: number, setpoint: number, heater: boolean }
    maxHistoryPoints: 2000,
    timeWindowSec: 60, // 1 min por defecto
    chartPaused: false,

    // Física del simulador térmico
    simTemp: 24.5,
    simThermalMass: 0.0
};


/* ==========================================================================
   3. NOTIFICACIONES TOAST (SIN ALERT)
   ========================================================================== */
function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    
    const styles = {
        info: 'bg-slate-800 border-slate-700 text-slate-100',
        success: 'bg-emerald-950/95 border-emerald-500/50 text-emerald-200',
        warning: 'bg-amber-950/95 border-amber-500/50 text-amber-200',
        error: 'bg-red-950/95 border-red-500/50 text-red-200'
    };

    toast.className = `pointer-events-auto px-4 py-3 rounded-xl border shadow-xl backdrop-blur-md text-xs sm:text-sm font-medium flex items-center justify-between gap-3 transition-all duration-300 transform translate-y-2 opacity-0 ${styles[type] || styles.info}`;
    toast.innerHTML = `<span>${message}</span>`;
    container.appendChild(toast);

    requestAnimationFrame(() => {
        toast.classList.remove('translate-y-2', 'opacity-0');
    });

    setTimeout(() => {
        toast.classList.add('opacity-0', 'translate-y-2');
        setTimeout(() => toast.remove(), 300);
    }, 3200);
}


/* ==========================================================================
   4. CONEXIÓN WEBSOCKET Y MODO SIMULACIÓN EN VIVO
   ========================================================================== */
function updateConnectionUI() {
    const dot = document.getElementById('conn-dot');
    const text = document.getElementById('conn-text');
    const btnConnect = document.getElementById('btn-connect');
    const btnSim = document.getElementById('btn-sim');
    const ipInput = document.getElementById('esp-ip');

    if (state.mode === 'ws') {
        dot.className = 'w-2.5 h-2.5 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]';
        text.textContent = 'Conectado (ESP32)';
        text.className = 'text-emerald-400 font-semibold';
        btnConnect.textContent = 'Desconectar';
        btnConnect.className = 'px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs sm:text-sm font-semibold transition cursor-pointer';
        ipInput.disabled = true;
        btnSim.classList.remove('bg-amber-500/20', 'border-amber-400');
    } else if (state.mode === 'sim') {
        dot.className = 'w-2.5 h-2.5 rounded-full bg-amber-400 animate-pulse';
        text.textContent = 'Simulación Activa';
        text.className = 'text-amber-400 font-semibold';
        btnConnect.textContent = 'Conectar';
        btnConnect.className = 'px-3.5 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs sm:text-sm font-semibold transition cursor-pointer';
        ipInput.disabled = false;
        btnSim.classList.add('bg-amber-500/20', 'border-amber-400');
    } else {
        dot.className = 'w-2.5 h-2.5 rounded-full bg-slate-500';
        text.textContent = 'Desconectado';
        text.className = 'text-slate-300';
        btnConnect.textContent = 'Conectar';
        btnConnect.className = 'px-3.5 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs sm:text-sm font-semibold transition cursor-pointer';
        ipInput.disabled = false;
        btnSim.classList.remove('bg-amber-500/20', 'border-amber-400');
    }
}

function disconnectAll() {
    if (state.ws) {
        state.ws.onclose = null;
        state.ws.close();
        state.ws = null;
    }
    if (state.simInterval) {
        clearInterval(state.simInterval);
        state.simInterval = null;
    }
    state.mode = 'disconnected';
    state.heaterOn = false;
    updateHeaterVisuals();
    updateConnectionUI();
}

function toggleConnection() {
    if (state.mode === 'ws') {
        disconnectAll();
        showToast('Desconectado del ESP32-C3', 'info');
        return;
    }

    if (state.mode === 'sim') {
        disconnectAll();
    }

    let rawAddress = document.getElementById('esp-ip').value.trim();
    if (!rawAddress) {
        showToast('Ingresa una dirección IP o dominio válido', 'warning');
        return;
    }
    if (!rawAddress.includes(':')) {
        rawAddress += ':81';
        document.getElementById('esp-ip').value = rawAddress;
    }

    const wsUrl = `ws://${rawAddress}`;
    showToast(`Conectando a ${wsUrl}...`, 'info');

    try {
        const socket = new WebSocket(wsUrl);
        
        socket.onopen = () => {
            state.ws = socket;
            state.mode = 'ws';
            updateConnectionUI();
            showToast('¡Conexión WebSocket establecida con ESP32-C3!', 'success');
            sendSetpointCommand(false);
        };

        socket.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);
                processIncomingTelemetry(data);
            } catch (e) {
                console.warn('JSON inválido recibido:', event.data);
            }
        };

        socket.onerror = () => {
            showToast('Error de conexión con ESP32-C3. Verifica IP o usa modo Simular.', 'error');
        };

        socket.onclose = () => {
            if (state.mode === 'ws') {
                disconnectAll();
                showToast('Se perdió la conexión con el ESP32-C3', 'warning');
            }
        };
    } catch (err) {
        showToast('No se pudo iniciar WebSocket (revisa protocolo HTTPS/HTTP)', 'error');
    }
}

function toggleSimulation() {
    if (state.mode === 'sim') {
        disconnectAll();
        showToast('Modo simulación detenido', 'info');
        return;
    }

    disconnectAll();
    state.mode = 'sim';
    state.simTemp = state.currentTemp !== null ? state.currentTemp : 25.0;
    updateConnectionUI();
    showToast('Modo Simulación en vivo iniciado', 'warning');

    state.simInterval = setInterval(() => {
        const ambientTemp = 24.0;
        
        if (!state.systemEnabled) {
            state.heaterOn = false;
        } else {
            if (state.simTemp <= (state.activeSetpoint - state.activeHysteresis)) {
                state.heaterOn = true;
            } else if (state.simTemp >= (state.activeSetpoint + state.activeHysteresis)) {
                state.heaterOn = false;
            }
        }

        const targetInertia = state.heaterOn ? 1.0 : 0.0;
        state.simThermalMass += (targetInertia - state.simThermalMass) * 0.18;

        const heatingRate = state.simThermalMass * 1.45;
        const coolingRate = (state.simTemp - ambientTemp) * 0.014;
        const sensorNoise = (Math.random() - 0.5) * 0.12;

        state.simTemp = Math.max(ambientTemp, state.simTemp + heatingRate - coolingRate + sensorNoise);

        processIncomingTelemetry({
            temp: parseFloat(state.simTemp.toFixed(1)),
            setpoint: state.activeSetpoint,
            hysteresis: state.activeHysteresis,
            heater: state.heaterOn,
            enabled: state.systemEnabled
        });
    }, 500);
}


/* ==========================================================================
   5. PROCESAMIENTO DE TELEMETRÍA Y CONTROL DE PLANCHA
   ========================================================================== */
function processIncomingTelemetry(data) {
    if (typeof data.temp === 'number') {
        state.currentTemp = data.temp;
        if (data.temp < state.minTemp) state.minTemp = data.temp;
        if (data.temp > state.maxTemp) state.maxTemp = data.temp;

        document.getElementById('current-temp-display').textContent = data.temp.toFixed(1);
        document.getElementById('min-temp').textContent = state.minTemp.toFixed(1);
        document.getElementById('max-temp').textContent = state.maxTemp.toFixed(1);

        const delta = data.temp - state.activeSetpoint;
        const deltaEl = document.getElementById('delta-temp');
        deltaEl.textContent = `${delta >= 0 ? '+' : ''}${delta.toFixed(1)} °C`;
        deltaEl.className = `font-mono text-sm font-bold mt-0.5 block ${Math.abs(delta) <= state.activeHysteresis ? 'text-emerald-400' : (delta < 0 ? 'text-cyan-400' : 'text-orange-400')}`;
    }

    if (typeof data.setpoint === 'number') {
        state.activeSetpoint = data.setpoint;
        document.getElementById('active-setpoint-display').textContent = data.setpoint.toFixed(1);
    }

    if (typeof data.hysteresis === 'number') {
        state.activeHysteresis = data.hysteresis;
        document.getElementById('active-hyst-display').textContent = data.hysteresis.toFixed(1);
    }

    if (typeof data.heater === 'boolean') {
        state.heaterOn = data.heater;
    }

    if (typeof data.enabled === 'boolean' && state.mode === 'ws') {
        state.systemEnabled = data.enabled;
        document.getElementById('master-switch').checked = data.enabled;
        document.getElementById('master-switch-text').textContent = data.enabled ? 'Sistema Habilitado' : 'Sistema Inactivo';
    }

    updateHeaterVisuals();

    if (typeof data.temp === 'number') {
        const now = new Date();
        const timeStr = now.toTimeString().split(' ')[0];
        state.history.push({
            timestamp: now.getTime(),
            timeStr: timeStr,
            temp: data.temp,
            setpoint: state.activeSetpoint,
            heater: state.heaterOn
        });

        if (state.history.length > state.maxHistoryPoints) {
            state.history.shift();
        }

        document.getElementById('sample-count').textContent = state.history.length;
        if (!state.chartPaused) {
            drawChart();
        }
    }
}

function updateHeaterVisuals() {
    const card = document.getElementById('heater-status-card');
    const led = document.getElementById('heater-led');
    const label = document.getElementById('heater-state-label');

    if (!state.systemEnabled) {
        card.classList.remove('heater-active-glow', 'border-cyan-500/40');
        card.classList.add('border-slate-800');
        led.className = 'w-3.5 h-3.5 rounded-full bg-slate-600';
        label.textContent = 'APAGADO';
        label.className = 'text-xl font-extrabold tracking-wide text-slate-400';
    } else if (state.heaterOn) {
        card.classList.remove('border-slate-800', 'border-cyan-500/40');
        card.classList.add('heater-active-glow');
        led.className = 'w-3.5 h-3.5 rounded-full bg-orange-500 shadow-[0_0_12px_#f97316] animate-ping';
        label.textContent = 'CALENTANDO';
        label.className = 'text-xl font-extrabold tracking-wide text-orange-400';
    } else {
        card.classList.remove('heater-active-glow', 'border-slate-800');
        card.classList.add('border-cyan-500/40');
        led.className = 'w-3.5 h-3.5 rounded-full bg-cyan-400 shadow-[0_0_10px_#22d3ee]';
        label.textContent = 'EN REPOSO (OBJETIVO)';
        label.className = 'text-xl font-extrabold tracking-wide text-cyan-400';
    }
}

setInterval(() => {
    if (state.heaterOn && state.systemEnabled && state.mode !== 'disconnected') {
        state.heaterActiveSeconds++;
        const hrs = String(Math.floor(state.heaterActiveSeconds / 3600)).padStart(2, '0');
        const mins = String(Math.floor((state.heaterActiveSeconds % 3600) / 60)).padStart(2, '0');
        const secs = String(state.heaterActiveSeconds % 60).padStart(2, '0');
        document.getElementById('active-timer').textContent = `${hrs}:${mins}:${secs}`;
    }
}, 1000);


/* ==========================================================================
   6. CONTROLES DE SETPOINT E INTERRUPTOR MAESTRO
   ========================================================================== */
function adjustInputSetpoint(delta) {
    const input = document.getElementById('input-setpoint');
    let val = parseFloat(input.value) || 0;
    val = Math.min(300, Math.max(0, val + delta));
    input.value = val.toFixed(1);
    syncSliderFromInput();
}

function setQuickPreset(temp) {
    const input = document.getElementById('input-setpoint');
    input.value = temp.toFixed(1);
    syncSliderFromInput();
}

function syncSliderFromInput() {
    const val = parseFloat(document.getElementById('input-setpoint').value) || 20;
    const slider = document.getElementById('slider-setpoint');
    slider.value = Math.min(220, Math.max(20, val));
}

function syncInputFromSlider() {
    const val = parseFloat(document.getElementById('slider-setpoint').value);
    document.getElementById('input-setpoint').value = val.toFixed(1);
}

function handleMasterSwitch() {
    const isChecked = document.getElementById('master-switch').checked;
    state.systemEnabled = isChecked;
    document.getElementById('master-switch-text').textContent = isChecked ? 'Sistema Habilitado' : 'Sistema Inactivo';
    updateHeaterVisuals();
    sendSetpointCommand(false);
    showToast(isChecked ? 'Control térmico ACTIVADO' : 'Control térmico APAGADO', isChecked ? 'success' : 'info');
}

function sendSetpointCommand(notify = true) {
    const spVal = parseFloat(document.getElementById('input-setpoint').value);
    const hystVal = parseFloat(document.getElementById('input-hysteresis').value);

    if (isNaN(spVal) || spVal < 0 || spVal > 350) {
        showToast('Ingresa una temperatura válida entre 0°C y 350°C', 'error');
        return;
    }

    state.activeSetpoint = spVal;
    state.activeHysteresis = isNaN(hystVal) ? 0.5 : Math.max(0.1, hystVal);

    document.getElementById('active-setpoint-display').textContent = state.activeSetpoint.toFixed(1);
    document.getElementById('active-hyst-display').textContent = state.activeHysteresis.toFixed(1);

    const payload = JSON.stringify({
        setpoint: state.activeSetpoint,
        hysteresis: state.activeHysteresis,
        enabled: state.systemEnabled
    });

    if (state.mode === 'ws' && state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(payload);
        if (notify) showToast(`Enviado al ESP32: ${state.activeSetpoint.toFixed(1)} °C`, 'success');
    } else if (state.mode === 'sim') {
        if (notify) showToast(`Setpoint simulado actualizado: ${state.activeSetpoint.toFixed(1)} °C`, 'success');
    } else {
        if (notify) showToast(`Setpoint guardado (${state.activeSetpoint.toFixed(1)} °C). Conecta el ESP32 para transmitir.`, 'warning');
    }

    drawChart();
}


/* ==========================================================================
   7. MOTOR DE GRÁFICA INTERACTIVA EN TIEMPO REAL (CANVAS HDPI NATIVO)
   ========================================================================== */
const canvas = document.getElementById('thermalChart');
const ctx = canvas.getContext('2d');
let renderedPoints = [];

function resizeCanvas() {
    const wrapper = document.getElementById('canvas-wrapper');
    const rect = wrapper.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);
    drawChart();
}
window.addEventListener('resize', resizeCanvas);

function setTimeWindow(seconds) {
    state.timeWindowSec = seconds;
    document.querySelectorAll('.win-btn').forEach(btn => {
        btn.className = 'win-btn px-2.5 py-1 rounded-lg text-slate-400 hover:text-white transition cursor-pointer';
    });
    document.getElementById(`win-${seconds}`).className = 'win-btn px-2.5 py-1 rounded-lg bg-slate-800 text-white transition cursor-pointer';
    drawChart();
}

function toggleChartPause() {
    state.chartPaused = !state.chartPaused;
    document.getElementById('chart-paused-badge').classList.toggle('hidden', !state.chartPaused);
    document.getElementById('text-pause').textContent = state.chartPaused ? 'Reanudar' : 'Pausar';
    if (!state.chartPaused) drawChart();
}

function clearHistory() {
    state.history = [];
    state.minTemp = Infinity;
    state.maxTemp = -Infinity;
    document.getElementById('min-temp').textContent = '--';
    document.getElementById('max-temp').textContent = '--';
    document.getElementById('sample-count').textContent = '0';
    drawChart();
    showToast('Historial de gráfica limpiado', 'info');
}

function exportCSV() {
    if (state.history.length === 0) {
        showToast('No hay datos registrados para exportar', 'warning');
        return;
    }
    let csv = 'Timestamp,Hora,Temperatura_C,Setpoint_C,Plancha_Activa\n';
    state.history.forEach(row => {
        csv += `${row.timestamp},${row.timeStr},${row.temp.toFixed(2)},${row.setpoint.toFixed(2)},${row.heater ? 1 : 0}\n`;
    });

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `registro_termico_esp32_${new Date().toISOString().slice(0,19).replace(/:/g,'-')}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    showToast('Archivo CSV descargado', 'success');
}

function drawChart() {
    const wrapper = document.getElementById('canvas-wrapper');
    const width = wrapper.clientWidth;
    const height = wrapper.clientHeight;
    if (width === 0 || height === 0) return;

    ctx.clearRect(0, 0, width, height);

    const pad = { top: 20, right: 20, bottom: 30, left: 46 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const now = state.history.length > 0 ? state.history[state.history.length - 1].timestamp : Date.now();
    const windowMs = state.timeWindowSec * 1000;
    const minTime = now - windowMs;
    const visibleData = state.history.filter(d => d.timestamp >= minTime);

    let minY = Math.max(0, state.activeSetpoint - 15);
    let maxY = state.activeSetpoint + 15;

    visibleData.forEach(d => {
        if (d.temp - 5 < minY) minY = Math.max(0, Math.floor((d.temp - 5) / 5) * 5);
        if (d.temp + 5 > maxY) maxY = Math.ceil((d.temp + 5) / 5) * 5;
        if (d.setpoint + 5 > maxY) maxY = Math.ceil((d.setpoint + 5) / 5) * 5;
    });
    if (maxY - minY < 10) maxY = minY + 10;

    const getX = (ts) => pad.left + ((ts - minTime) / windowMs) * plotW;
    const getY = (val) => pad.top + plotH - ((val - minY) / (maxY - minY)) * plotH;

    // 1. Cuadrícula horizontal
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1;
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.fillStyle = '#64748b';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const ySteps = 5;
    for (let i = 0; i <= ySteps; i++) {
        const val = minY + (i / ySteps) * (maxY - minY);
        const y = getY(val);
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(width - pad.right, y);
        ctx.stroke();
        ctx.fillText(`${val.toFixed(0)}°`, pad.left - 8, y);
    }

    // 2. Cuadrícula vertical
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xSteps = 4;
    for (let i = 0; i <= xSteps; i++) {
        const ts = minTime + (i / xSteps) * windowMs;
        const x = getX(ts);
        ctx.beginPath();
        ctx.moveTo(x, pad.top);
        ctx.lineTo(x, height - pad.bottom);
        ctx.stroke();

        const d = new Date(ts);
        const label = d.toTimeString().split(' ')[0];
        ctx.fillText(label, x, height - pad.bottom + 8);
    }

    // 3. Línea Setpoint
    const spY = getY(state.activeSetpoint);
    if (spY >= pad.top && spY <= height - pad.bottom) {
        ctx.save();
        ctx.strokeStyle = '#f97316';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(pad.left, spY);
        ctx.lineTo(width - pad.right, spY);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = '#f97316';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText(`Obj: ${state.activeSetpoint.toFixed(1)}°C`, pad.left + 6, spY - 4);
    }

    if (visibleData.length === 0) {
        ctx.fillStyle = '#475569';
        ctx.font = '13px "Inter", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('Esperando telemetría del ESP32-C3 o Simulador...', pad.left + plotW / 2, pad.top + plotH / 2);
        renderedPoints = [];
        return;
    }

    // 4. Sombreado plancha activa
    renderedPoints = [];
    for (let i = 0; i < visibleData.length; i++) {
        const pt = visibleData[i];
        const x1 = getX(pt.timestamp);
        const y1 = getY(pt.temp);
        renderedPoints.push({ x: x1, y: y1, data: pt });

        if (pt.heater && i < visibleData.length - 1) {
            const x2 = getX(visibleData[i + 1].timestamp);
            ctx.fillStyle = 'rgba(249, 115, 22, 0.16)';
            ctx.fillRect(x1, pad.top, Math.max(1, x2 - x1), plotH);
        }
    }

    // 5. Área degradada
    const grad = ctx.createLinearGradient(0, pad.top, 0, height - pad.bottom);
    grad.addColorStop(0, 'rgba(34, 211, 238, 0.25)');
    grad.addColorStop(1, 'rgba(34, 211, 238, 0.0)');

    ctx.beginPath();
    ctx.moveTo(renderedPoints[0].x, height - pad.bottom);
    renderedPoints.forEach(p => ctx.lineTo(p.x, p.y));
    ctx.lineTo(renderedPoints[renderedPoints.length - 1].x, height - pad.bottom);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // 6. Línea principal
    ctx.beginPath();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#22d3ee';
    ctx.lineJoin = 'round';
    renderedPoints.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
    });
    ctx.stroke();

    // 7. Punto final
    const lastPt = renderedPoints[renderedPoints.length - 1];
    ctx.beginPath();
    ctx.arc(lastPt.x, lastPt.y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = '#22d3ee';
    ctx.fill();
    ctx.strokeStyle = '#090d16';
    ctx.lineWidth = 1.5;
    ctx.stroke();
}

function handleChartHover(clientX) {
    if (renderedPoints.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const mouseX = clientX - rect.left;
    const tooltip = document.getElementById('chart-tooltip');

    let closest = null;
    let minDist = Infinity;
    for (const pt of renderedPoints) {
        const dist = Math.abs(pt.x - mouseX);
        if (dist < minDist) {
            minDist = dist;
            closest = pt;
        }
    }

    if (closest && minDist < 35) {
        tooltip.classList.remove('hidden');
        document.getElementById('tt-time').textContent = closest.data.timeStr;
        document.getElementById('tt-temp').textContent = closest.data.temp.toFixed(1);
        document.getElementById('tt-set').textContent = closest.data.setpoint.toFixed(1);
        const hEl = document.getElementById('tt-heater');
        hEl.textContent = closest.data.heater ? 'Plancha: CALENTANDO' : 'Plancha: REPOSO';
        hEl.className = `text-[10px] font-semibold mt-0.5 ${closest.data.heater ? 'text-orange-400' : 'text-slate-400'}`;

        const leftPos = Math.min(rect.width - 135, Math.max(10, closest.x + 12));
        const topPos = Math.max(10, closest.y - 30);
        tooltip.style.left = `${leftPos}px`;
        tooltip.style.top = `${topPos}px`;
    } else {
        tooltip.classList.add('hidden');
    }
}

canvas.addEventListener('mousemove', (e) => handleChartHover(e.clientX));
canvas.addEventListener('touchmove', (e) => {
    if (e.touches.length > 0) handleChartHover(e.touches[0].clientX);
}, { passive: true });
canvas.addEventListener('mouseleave', () => document.getElementById('chart-tooltip').classList.add('hidden'));
canvas.addEventListener('touchend', () => document.getElementById('chart-tooltip').classList.add('hidden'));


/* ==========================================================================
   8. MODAL DE CÓDIGO ESP32-C3 Y COPIADO AL PORTAPAPELES
   ========================================================================== */
function toggleFirmwareModal(show) {
    const modal = document.getElementById('firmware-modal');
    modal.classList.toggle('hidden', !show);
}

function copyFirmwareCode() {
    const codeText = document.getElementById('esp32-code-block').innerText;
    const tempArea = document.createElement('textarea');
    tempArea.value = codeText;
    document.body.appendChild(tempArea);
    tempArea.select();
    try {
        document.execCommand('copy');
        showToast('Código Arduino C++ copiado al portapapeles', 'success');
    } catch (err) {
        showToast('No se pudo copiar automáticamente', 'error');
    }
    document.body.removeChild(tempArea);
}

window.onload = () => {
    resizeCanvas();
};

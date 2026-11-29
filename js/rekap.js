const RekapModule = {
  pieChartInstance: null,
  currentHasilList: [],

  normalizeText(str) {
    return String(str || '').replace(/\s+/g, ' ').trim().toUpperCase();
  },

  getKopUrl() {
    if (typeof DB !== 'undefined' && typeof DB.getKopSekolahUrl === 'function') {
      return DB.getKopSekolahUrl();
    }
    return (typeof CONFIG !== 'undefined' && CONFIG.KOP_SEKOLAH_URL)
      ? CONFIG.KOP_SEKOLAH_URL
      : 'https://nbwpnhshhpfqtmbwewgk.supabase.co/storage/v1/object/public/media-sekolah/kop_sekolah.png';
  },

  async getKepalaSekolah() {
    if (typeof JadwalModule !== 'undefined' && JadwalModule.lastKepalaSekolah && !JadwalModule.lastKepalaSekolah.nama.startsWith('.')) {
      return JadwalModule.lastKepalaSekolah;
    }
    if (typeof DB !== 'undefined' && typeof DB.getKepalaSekolah === 'function') {
      return await DB.getKepalaSekolah();
    }
    return {
      nama: '..................................................',
      nip: '............................................'
    };
  },

  getGuruPairs() {
    if (!State.currentUser || State.currentUser.role !== 'guru') return [];
    if (typeof GuruModule !== 'undefined' && typeof GuruModule.getGuruPairs === 'function') {
      return GuruModule.getGuruPairs(State.currentUser);
    }

    const rawMapel = String(State.currentUser.mapel_diampu || '').trim();
    const rawKelas = String(State.currentUser.kelas_diampu || '').trim();
    if (!rawMapel || rawMapel === '-') return [];

    const pairs = [];
    const legacyKelasList = (!rawKelas || rawKelas === '-' || rawKelas.toUpperCase() === 'ALL')
      ? []
      : rawKelas.split(',').map(k => k.trim()).filter(Boolean);

    rawMapel.split(',').map(s => s.trim()).filter(Boolean).forEach(token => {
      const match = token.match(/^(.+?)\s*\(([^()]+)\)$/);
      if (match) {
        pairs.push({ mapel: match[1].trim(), kelas: match[2].trim() });
      } else if (legacyKelasList.length > 0) {
        legacyKelasList.forEach(k => pairs.push({ mapel: token, kelas: k }));
      } else {
        pairs.push({ mapel: token, kelas: '*' });
      }
    });
    return pairs;
  },

  isAllowedForCurrentUser(targetMapel, targetKelas = null) {
    if (!State.currentUser || State.currentUser.role !== 'guru') return true;
    const pairs = this.getGuruPairs();
    if (pairs.length === 0) return false;

    const mUpper = this.normalizeText(targetMapel);
    if (!targetKelas) {
      return pairs.some(p => this.normalizeText(p.mapel) === mUpper);
    }

    const kUpper = this.normalizeText(targetKelas);
    return pairs.some(p => this.normalizeText(p.mapel) === mUpper && (p.kelas === '*' || this.normalizeText(p.kelas) === kUpper));
  },

  isKelasAllowedForGuru(targetKelas) {
    if (!State.currentUser || State.currentUser.role !== 'guru') return true;
    const pairs = this.getGuruPairs();
    if (pairs.length === 0) return false;
    const kUpper = this.normalizeText(targetKelas);
    return pairs.some(p => p.kelas === '*' || this.normalizeText(p.kelas) === kUpper);
  },

  makeStudentMatchKey(nama, kelas) {
    return `${this.normalizeText(nama)}___${this.normalizeText(kelas)}`;
  },

  deduplicateHasilList(rows) {
    const map = new Map();
    const rankStatus = (st) => {
      const s = this.normalizeText(st);
      if (s === 'SELESAI') return 3;
      if (s === 'DIDISKUALIFIKASI') return 2;
      return 1;
    };

    (rows || []).forEach(r => {
      const idKey = String(r.id_siswa || r.ID_SISWA || '').trim();
      const namaKey = this.normalizeText(r.nama_siswa || r.NAMA_SISWA || '');
      const kelasKey = this.normalizeText(r.kelas || r.KELAS || '');
      const mapelKey = this.normalizeText(r.mapel || r.MAPEL || '');
      const studentIdentity = idKey ? `ID:${idKey}` : `NK:${namaKey}_${kelasKey}`;
      const key = `${studentIdentity}__${mapelKey}`;

      const existing = map.get(key);
      if (!existing) {
        map.set(key, r);
        return;
      }

      const rRank = rankStatus(r.status_selesai);
      const eRank = rankStatus(existing.status_selesai);
      const rNilai = Number(r.nilai || 0);
      const eNilai = Number(existing.nilai || 0);
      const rId = Number(r.id || 0);
      const eId = Number(existing.id || 0);

      if (
        rRank > eRank ||
        (rRank === eRank && rNilai > eNilai) ||
        (rRank === eRank && rNilai === eNilai && rId > eId)
      ) {
        map.set(key, r);
      }
    });

    return Array.from(map.values());
  },

  async cleanupDuplicateRecordsInDB(rawHasil, normalizedList) {
    if (!navigator.onLine || typeof DB === 'undefined' || typeof DB.getClient !== 'function') return;
    if (!Array.isArray(rawHasil) || rawHasil.length <= normalizedList.length) return;

    try {
      const keepIds = new Set(normalizedList.map(item => Number(item.id)).filter(Boolean));
      const duplicateIds = rawHasil
        .map(r => Number(r.id || r.ID))
        .filter(id => id && !keepIds.has(id));

      if (duplicateIds.length === 0) return;

      const client = await DB.getClient();
      if (!client) return;

      for (let i = 0; i < duplicateIds.length; i += 100) {
        const chunk = duplicateIds.slice(i, i + 100);
        await client.from('hasil_ujian').delete().in('id', chunk);
      }
      console.log(`[RekapModule] Berhasil membersihkan ${duplicateIds.length} baris duplikat dari database.`);
    } catch (e) {
      console.warn("[RekapModule] Pembersihan duplikat otomatis dilewati:", e.message);
    }
  },

  async fetchAndNormalizeHasil() {
    try {
      const rawHasil = await DB.fetchHasilUjian();
      const siswaList = State.siswaList && State.siswaList.length > 0 ? State.siswaList : await DB.fetchSiswa();

      const mapped = (rawHasil || []).map(h => {
        const idSiswaStr = String(h.id_siswa || h.ID_SISWA || h.nisn || h.NISN || '').trim();
        const namaHasilStr = String(h.nama_siswa || h.NAMA_SISWA || h.nama || '').trim().toLowerCase();
        
        const profilSiswa = siswaList.find(s => 
          (idSiswaStr !== '' && String(s.id_siswa || '').trim() === idSiswaStr) || 
          (idSiswaStr !== '' && String(s.nisn || s.NISN || '').trim() === idSiswaStr) ||
          (idSiswaStr !== '' && String(s.user || '').trim() === idSiswaStr) ||
          (namaHasilStr !== '' && String(s.nama || '').trim().toLowerCase() === namaHasilStr)
        );

        const namaFix = profilSiswa ? profilSiswa.nama : (h.nama_siswa || h.NAMA_SISWA || h.nama || '-');
        const nisnFix = profilSiswa ? (profilSiswa.NISN || profilSiswa.nisn || '-') : (h.NISN || h.nisn || '-');
        const kelasFix = profilSiswa ? profilSiswa.kelas : (h.kelas || h.KELAS || '-');
        const mapelFix = h.mapel || h.MAPEL || h.nama_mapel || '-';
        const nilaiFix = h.nilai !== undefined ? h.nilai : (h.NILAI !== undefined ? h.NILAI : 0);
        const pelanggaranFix = h.jumlah_pelanggaran !== undefined ? h.jumlah_pelanggaran : (h.JUMLAH_PELANGGARAN || 0);
        const statusFix = String(h.status_selesai || h.STATUS_SELESAI || 'SELESAI').trim().toUpperCase();
        const waktuFix = h.waktu_selesai || h.WAKTU_SELESAI || new Date().toISOString();

        return {
          id: h.id || h.ID,
          id_siswa: idSiswaStr,
          nama_siswa: namaFix,
          nisn: nisnFix,
          kelas: kelasFix,
          mapel: mapelFix,
          nilai: nilaiFix,
          jumlah_pelanggaran: pelanggaranFix,
          status_selesai: statusFix,
          waktu_selesai: waktuFix
        };
      });

      const deduplicated = this.deduplicateHasilList(mapped);
      if (mapped.length > deduplicated.length) {
        this.cleanupDuplicateRecordsInDB(rawHasil, deduplicated);
      }
      return deduplicated;
    } catch (err) {
      console.error("[RekapModule] Gagal normalisasi hasil ujian:", err.message);
      return [];
    }
  },

  async refreshMonitoringData() {
    try {
      const siswaList = State.siswaList && State.siswaList.length > 0 ? State.siswaList : await DB.fetchSiswa();
      State.siswaList = siswaList;

      let hasilList = await this.fetchAndNormalizeHasil();

      if (State.currentUser && State.currentUser.role === 'guru') {
        hasilList = hasilList.filter(h => this.isAllowedForCurrentUser(h.mapel, h.kelas));
      }

      const activeSiswa = siswaList.filter(s => 
        String(s.status).toLowerCase() === 'aktif' && this.isKelasAllowedForGuru(s.kelas)
      );
      const totalSiswa = activeSiswa.length;

      let countSelesai = 0;
      let countMengerjakan = 0;
      let countMelanggar = 0;

      const statusPerSiswa = {};
      hasilList.forEach(h => {
        const key = this.makeStudentMatchKey(h.nama_siswa, h.kelas);
        statusPerSiswa[key] = h;
      });

      Object.values(statusPerSiswa).forEach(h => {
        if (h.status_selesai === 'DIDISKUALIFIKASI' || Number(h.jumlah_pelanggaran) > 0) {
          countMelanggar++;
        }
        if (h.status_selesai === 'MENGERJAKAN') {
          countMengerjakan++;
        } else if (h.status_selesai === 'SELESAI' || h.status_selesai === 'DIDISKUALIFIKASI') {
          countSelesai++;
        }
      });

      const countBelumMulai = Math.max(0, totalSiswa - (countSelesai + countMengerjakan));

      const cardsContainer = document.getElementById('dashboard-summary-cards');
      if (cardsContainer) {
        cardsContainer.innerHTML = `
          <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
            <div class="text-[11px] font-bold text-slate-400 uppercase">Total Siswa</div>
            <div class="text-2xl font-black text-slate-800 mt-1">${totalSiswa}</div>
            <div class="text-[10px] text-slate-500 mt-1">Peserta Terdaftar Aktif</div>
          </div>

          <div class="bg-emerald-50 p-4 rounded-2xl border border-emerald-200 shadow-sm">
            <div class="text-[11px] font-bold text-emerald-700 uppercase">Sudah Selesai</div>
            <div class="text-2xl font-black text-emerald-800 mt-1">${countSelesai}</div>
            <div class="text-[10px] text-emerald-600 mt-1">Ujian Terkirim</div>
          </div>

          <div class="bg-blue-50 p-4 rounded-2xl border border-blue-200 shadow-sm">
            <div class="text-[11px] font-bold text-blue-700 uppercase">Mengerjakan</div>
            <div class="text-2xl font-black text-blue-800 mt-1">${countMengerjakan}</div>
            <div class="text-[10px] text-blue-600 mt-1">Aktif di Ruang Tes</div>
          </div>

          <div class="bg-slate-50 p-4 rounded-2xl border border-slate-200 shadow-sm">
            <div class="text-[11px] font-bold text-slate-600 uppercase">Belum Mulai</div>
            <div class="text-2xl font-black text-slate-700 mt-1">${countBelumMulai}</div>
            <div class="text-[10px] text-slate-500 mt-1">Menunggu Login</div>
          </div>

          <div class="bg-rose-50 p-4 rounded-2xl border border-rose-200 shadow-sm">
            <div class="text-[11px] font-bold text-rose-700 uppercase">Melanggar</div>
            <div class="text-2xl font-black text-rose-800 mt-1">${countMelanggar}</div>
            <div class="text-[10px] text-rose-600 mt-1">Peringatan / Diskualifikasi</div>
          </div>
        `;
      }

      this.renderDashboardPieChart({
        selesai: countSelesai,
        mengerjakan: countMengerjakan,
        belumMulai: countBelumMulai,
        melanggar: countMelanggar
      });

      this.renderDashboardKelasBreakdown(activeSiswa, statusPerSiswa);

      const logContainer = document.getElementById('monitoring-list-container');
      if (logContainer) {
        logContainer.innerHTML = '';
        if (!hasilList || hasilList.length === 0) {
          logContainer.innerHTML = `<p class="text-xs text-slate-500 italic p-4 text-center">Belum ada aktivitas ujian siswa yang tercatat sesuai pasangan mapel & kelas Anda.</p>`;
        } else {
          hasilList.slice().reverse().forEach((h) => {
            const isMengerjakan = h.status_selesai === 'MENGERJAKAN';
            const isDiskualifikasi = h.status_selesai === 'DIDISKUALIFIKASI';

            let badgeClass = 'bg-emerald-100 text-emerald-700';
            if (isMengerjakan) badgeClass = 'bg-blue-100 text-blue-700 animate-pulse';
            if (isDiskualifikasi) badgeClass = 'bg-rose-100 text-rose-700';

            const div = document.createElement('div');
            div.className = "flex justify-between items-center p-3 border rounded-xl bg-slate-50 text-xs shadow-sm hover:bg-blue-50/50 transition";
            div.innerHTML = `
              <div>
                <div class="font-bold text-slate-800">${h.nama_siswa} <span class="text-ocean-700 font-semibold">(${h.kelas})</span></div>
                <div class="text-[11px] text-slate-500 mt-0.5">Mata Ujian: <strong>${h.mapel}</strong> | Update: ${new Date(h.waktu_selesai).toLocaleTimeString('id-ID')} WITA</div>
              </div>
              <div class="text-right">
                <div class="text-sm font-extrabold ${isDiskualifikasi ? 'text-rose-600' : (isMengerjakan ? 'text-blue-600' : 'text-emerald-600')}">
                  ${isMengerjakan ? 'Sedang Tes...' : `Nilai: ${h.nilai}`}
                </div>
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${badgeClass}">
                  ${h.status_selesai} (${h.jumlah_pelanggaran}x Pelanggaran)
                </span>
              </div>
            `;
            logContainer.appendChild(div);
          });
        }
      }
    } catch (err) {
      console.error("[RekapModule] Error render dashboard:", err.message);
    }
  },

  renderDashboardPieChart(stats) {
    const canvas = document.getElementById('dashboard-pie-chart');
    if (!canvas || typeof Chart === 'undefined') return;

    if (this.pieChartInstance) {
      this.pieChartInstance.destroy();
    }

    const ctx = canvas.getContext('2d');
    this.pieChartInstance = new Chart(ctx, {
      type: 'pie',
      data: {
        labels: [
          `Sudah Selesai (${stats.selesai})`,
          `Sedang Mengerjakan (${stats.mengerjakan})`,
          `Belum Mulai (${stats.belumMulai})`,
          `Melanggar / Diskualifikasi (${stats.melanggar})`
        ],
        datasets: [{
          data: [stats.selesai, stats.mengerjakan, stats.belumMulai, stats.melanggar],
          backgroundColor: [
            '#10b981',
            '#3b82f6',
            '#94a3b8',
            '#f43f5e'
          ],
          borderColor: '#ffffff',
          borderWidth: 2
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'bottom',
            labels: {
              font: { size: 11, family: 'Inter', weight: '600' },
              padding: 12,
              usePointStyle: true
            }
          }
        }
      }
    });
  },

  renderDashboardKelasBreakdown(activeSiswa, statusPerSiswa) {
    const container = document.getElementById('dashboard-kelas-breakdown');
    if (!container) return;

    const kelasMap = {};
    activeSiswa.forEach(s => {
      const k = String(s.kelas || 'Tanpa Kelas').trim();
      if (!kelasMap[k]) {
        kelasMap[k] = { total: 0, selesai: 0, mengerjakan: 0, belum: 0, melanggar: 0 };
      }
      kelasMap[k].total++;

      const keySiswa = this.makeStudentMatchKey(s.nama, s.kelas);
      const record = statusPerSiswa[keySiswa];

      if (record) {
        if (record.status_selesai === 'DIDISKUALIFIKASI' || Number(record.jumlah_pelanggaran) > 0) {
          kelasMap[k].melanggar++;
        }
        if (record.status_selesai === 'MENGERJAKAN') {
          kelasMap[k].mengerjakan++;
        } else if (record.status_selesai === 'SELESAI' || record.status_selesai === 'DIDISKUALIFIKASI') {
          kelasMap[k].selesai++;
        }
      } else {
        kelasMap[k].belum++;
      }
    });

    const sortedKelas = Object.keys(kelasMap).sort();

    if (sortedKelas.length === 0) {
      container.innerHTML = `<p class="text-xs text-slate-500 text-center p-4">Belum ada data kelas terdaftar.</p>`;
      return;
    }

    let html = `
      <table class="w-full text-left border-collapse text-xs">
        <thead>
          <tr class="bg-slate-100 border-b border-slate-200 text-[10px] font-bold text-slate-600 uppercase">
            <th class="p-2.5">Kelas</th>
            <th class="p-2.5 text-center">Jml Siswa</th>
            <th class="p-2.5 text-center text-emerald-700">Selesai</th>
            <th class="p-2.5 text-center text-blue-700">Mengerjakan</th>
            <th class="p-2.5 text-center text-slate-600">Belum</th>
            <th class="p-2.5 text-center text-rose-700">Melanggar</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100 font-medium text-slate-700">
    `;

    sortedKelas.forEach(k => {
      const d = kelasMap[k];
      html += `
        <tr class="hover:bg-slate-50">
          <td class="p-2.5 font-bold text-slate-800">${k}</td>
          <td class="p-2.5 text-center font-extrabold">${d.total}</td>
          <td class="p-2.5 text-center"><span class="bg-emerald-100 text-emerald-800 font-bold px-2 py-0.5 rounded">${d.selesai}</span></td>
          <td class="p-2.5 text-center"><span class="bg-blue-100 text-blue-800 font-bold px-2 py-0.5 rounded">${d.mengerjakan}</span></td>
          <td class="p-2.5 text-center"><span class="bg-slate-100 text-slate-700 font-bold px-2 py-0.5 rounded">${d.belum}</span></td>
          <td class="p-2.5 text-center"><span class="bg-rose-100 text-rose-800 font-bold px-2 py-0.5 rounded">${d.melanggar}</span></td>
        </tr>
      `;
    });

    html += `</tbody></table>`;
    container.innerHTML = html;
  },

  async renderRekapNilai() {
    const container = document.getElementById('rekap-table-container');
    if (!container) return;

    try {
      if (typeof MapelModule !== 'undefined' && MapelModule.ensureMapelLoaded) {
        await MapelModule.ensureMapelLoaded();
      } else if (!State.mapelList || State.mapelList.length === 0) {
        State.mapelList = await DB.fetchMapel();
      }

      if (!State.siswaList || State.siswaList.length === 0) {
        State.siswaList = await DB.fetchSiswa();
      }

      let hasilList = await this.fetchAndNormalizeHasil();

      if (State.currentUser && State.currentUser.role === 'guru') {
        hasilList = hasilList.filter(h => this.isAllowedForCurrentUser(h.mapel, h.kelas));
      }

      const kelasSet = new Set(hasilList.map(h => h.kelas).filter(Boolean));
      const masterMapels = (typeof MapelModule !== 'undefined' && MapelModule.getMapelListForCurrentUser)
        ? MapelModule.getMapelListForCurrentUser()
        : [...new Set((State.mapelList || []).map(m => String(m || '').trim()).filter(Boolean))];
      const mapelSet = new Set(masterMapels);
      hasilList.forEach(h => { if (h.mapel) mapelSet.add(h.mapel); });

      if (State.currentUser && State.currentUser.role === 'guru') {
        this.getGuruPairs().forEach(p => {
          if (p.mapel) mapelSet.add(p.mapel);
          if (p.kelas && p.kelas !== '*') kelasSet.add(p.kelas);
        });
      }

      const htmlControls = `
        <div class="flex flex-wrap items-center justify-between gap-3 mb-4 p-3 bg-slate-50 rounded-xl border">
          <div class="flex flex-wrap items-center gap-2">
            <select id="rekap-filter-kelas" onchange="RekapModule.applyFilters()" class="border px-3 py-1.5 rounded-lg text-xs font-semibold bg-white text-slate-700">
              <option value="ALL">-- Semua Kelas --</option>
              ${Array.from(kelasSet).sort((a, b) => a.localeCompare(b, 'id')).map(k => `<option value="${k}">${k}</option>`).join('')}
            </select>
            <select id="rekap-filter-mapel" onchange="RekapModule.applyFilters()" class="border px-3 py-1.5 rounded-lg text-xs font-semibold bg-white text-slate-700">
              <option value="ALL">-- Semua Mapel --</option>
              ${Array.from(mapelSet).sort((a, b) => a.localeCompare(b, 'id')).map(m => `<option value="${m}">${m}</option>`).join('')}
            </select>
            <button type="button" onclick="RekapModule.printBeritaAcara()" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs px-3 py-1.5 rounded-lg shadow transition">
              📋 Berita Acara
            </button>
          </div>
          <div class="text-xs text-slate-500 font-bold">
            Total Record: <span id="rekap-total-count" class="text-ocean-700 font-extrabold">${hasilList.length}</span> Siswa
          </div>
        </div>
        <div id="rekap-table-data"></div>
      `;

      container.innerHTML = htmlControls;
      this.currentHasilList = hasilList;
      this.applyFilters();

    } catch (err) {
      console.error("[RekapModule] Error render rekap:", err.message);
    }
  },

  toggleRekapGroup(groupId) {
    const groupEl = document.getElementById(groupId);
    const iconBtn = document.getElementById(`btn-rekap-icon-${groupId}`);
    if (!groupEl) return;

    if (groupEl.classList.contains('hidden')) {
      groupEl.classList.remove('hidden');
      if (iconBtn) iconBtn.innerHTML = `<i class="fa-solid fa-chevron-up text-xs text-amber-300"></i>`;
    } else {
      groupEl.classList.add('hidden');
      if (iconBtn) iconBtn.innerHTML = `<i class="fa-solid fa-chevron-down text-xs"></i>`;
    }
  },

  applyFilters() {
    const containerData = document.getElementById('rekap-table-data');
    if (!containerData || !this.currentHasilList) return;

    const filterKelas = (document.getElementById('rekap-filter-kelas')?.value || 'ALL').trim();
    const filterMapel = (document.getElementById('rekap-filter-mapel')?.value || 'ALL').trim();

    let filtered = this.currentHasilList;

    if (filterKelas !== 'ALL') {
      filtered = filtered.filter(h => this.normalizeText(h.kelas) === this.normalizeText(filterKelas));
    }
    if (filterMapel !== 'ALL') {
      filtered = filtered.filter(h => this.normalizeText(h.mapel) === this.normalizeText(filterMapel));
    }

    const countElem = document.getElementById('rekap-total-count');
    if (countElem) countElem.textContent = filtered.length;

    if (filtered.length === 0) {
      containerData.innerHTML = `
        <div class="p-6 text-center text-xs text-slate-500 bg-slate-50 rounded-xl border">
          Tidak ada data hasil ujian yang sesuai dengan filter.
        </div>`;
      return;
    }

    const groupedMap = {};
    filtered.forEach(h => {
      const kelasName = String(h.kelas || 'Tanpa Kelas').trim();
      const mapelName = String(h.mapel || 'Tanpa Mapel').trim();
      const key = `${kelasName}___${mapelName}`;

      if (!groupedMap[key]) {
        groupedMap[key] = {
          kelas: kelasName,
          mapel: mapelName,
          items: []
        };
      }
      groupedMap[key].items.push(h);
    });

    const sortedKeys = Object.keys(groupedMap).sort((a, b) => {
      const gA = groupedMap[a];
      const gB = groupedMap[b];
      const cmpKelas = gA.kelas.localeCompare(gB.kelas, 'id');
      if (cmpKelas !== 0) return cmpKelas;
      return gA.mapel.localeCompare(gB.mapel, 'id');
    });

    containerData.innerHTML = '';
    let groupIdx = 0;

    sortedKeys.forEach(key => {
      groupIdx++;
      const group = groupedMap[key];
      const listSiswa = group.items.slice().sort((a, b) =>
        String(a.nama_siswa || '').localeCompare(String(b.nama_siswa || ''), 'id')
      );

      const safeGroupId = `rekap-group-${groupIdx}`;
      const encKelas = encodeURIComponent(group.kelas);
      const encMapel = encodeURIComponent(group.mapel);

      const finishedItems = listSiswa.filter(x => x.status_selesai !== 'MENGERJAKAN');
      const mengerjakanCount = listSiswa.length - finishedItems.length;
      const scores = finishedItems.map(x => Number(x.nilai) || 0);
      const avgScore = scores.length > 0 ? (scores.reduce((s, v) => s + v, 0) / scores.length).toFixed(1) : '0.0';
      const tuntasCount = scores.filter(s => s >= 75).length;

      let rowsHtml = '';
      listSiswa.forEach((h, idx) => {
        const safeNama = String(h.nama_siswa).replace(/'/g, "\'");
        const safeMapel = String(h.mapel).replace(/'/g, "\'");
        const isMengerjakan = h.status_selesai === 'MENGERJAKAN';
        const isDiskualifikasi = h.status_selesai === 'DIDISKUALIFIKASI';

        let statusBadgeClass = 'bg-emerald-100 text-emerald-700';
        if (isMengerjakan) statusBadgeClass = 'bg-blue-100 text-blue-700 animate-pulse';
        if (isDiskualifikasi) statusBadgeClass = 'bg-rose-100 text-rose-700';

        rowsHtml += `
          <tr class="hover:bg-slate-50 transition ${isMengerjakan ? 'bg-blue-50/40' : ''}">
            <td class="p-2.5 text-center font-bold text-slate-500">${idx + 1}</td>
            <td class="p-2.5 font-bold text-slate-800">${h.nama_siswa}</td>
            <td class="p-2.5 text-center font-mono text-slate-600">${h.nisn || '-'}</td>
            <td class="p-2.5 text-center font-extrabold text-sm ${isMengerjakan ? 'text-blue-600' : (Number(h.nilai) >= 75 ? 'text-emerald-700' : 'text-rose-600')}">
              ${isMengerjakan ? '-' : h.nilai}
            </td>
            <td class="p-2.5 text-center"><span class="font-bold text-amber-700">${h.jumlah_pelanggaran}x</span></td>
            <td class="p-2.5 text-center">
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${statusBadgeClass}">
                ${h.status_selesai}
              </span>
            </td>
            <td class="p-2.5 text-center">
              <button onclick="RekapModule.resetHasilSiswa(${h.id}, '${safeNama}', '${safeMapel}')" 
                      title="Reset & Izinkan Ujian Ulang"
                      class="bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold text-[11px] px-2.5 py-1 rounded-lg border border-rose-200 transition inline-flex items-center gap-1">
                <span>🔄 Reset</span>
              </button>
            </td>
          </tr>
        `;
      });

      const infoMengerjakan = mengerjakanCount > 0
        ? ` • <span class="text-sky-300 font-bold">Mengerjakan: ${mengerjakanCount}</span>`
        : '';

      const groupBox = document.createElement('div');
      groupBox.className = "bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden mb-3 transition hover:border-ocean-300";
      groupBox.innerHTML = `
        <div class="p-3.5 bg-ocean-900 text-white flex flex-wrap justify-between items-center gap-3 cursor-pointer select-none"
             onclick="RekapModule.toggleRekapGroup('${safeGroupId}')">
          <div class="flex items-center space-x-3">
            <div class="w-9 h-9 rounded-xl bg-white/10 flex items-center justify-center font-extrabold text-xs text-teal-300 flex-shrink-0">
              ${groupIdx}
            </div>
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <span class="bg-amber-400/20 text-amber-200 text-[11px] px-2.5 py-0.5 rounded-full font-extrabold border border-amber-300/40">
                  Kelas: ${group.kelas}
                </span>
                <h4 class="font-bold text-sm tracking-wide text-white">${group.mapel}</h4>
              </div>
              <p class="text-[11px] text-ocean-200 mt-0.5">
                Tercatat: <strong>${listSiswa.length} Siswa</strong>${infoMengerjakan} • Rata-Rata: <strong>${avgScore}</strong> • Tuntas (≥75): <strong>${tuntasCount}/${finishedItems.length}</strong>
              </p>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-1.5" onclick="event.stopPropagation()">
            <button type="button"
                    onclick="RekapModule.exportPDF('${encKelas}', '${encMapel}')"
                    title="Cetak Rekap Nilai Kelas Ini"
                    class="bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px] px-2.5 py-1.5 rounded-lg shadow transition flex items-center gap-1">
              <span>🖨️ Cetak Nilai</span>
            </button>

            <button type="button"
                    onclick="RekapModule.printBeritaAcara('${encKelas}', '${encMapel}')"
                    title="Cetak Berita Acara Ujian Kelas Ini"
                    class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-[11px] px-2.5 py-1.5 rounded-lg shadow transition hidden sm:flex items-center gap-1">
              <span>📋 Berita Acara</span>
            </button>

            <button type="button"
                    onclick="RekapModule.deleteGroupHasil('${encKelas}', '${encMapel}', ${listSiswa.length})"
                    title="Hapus Seluruh Data Nilai & Sesi Mengerjakan Kelas & Mapel Ini"
                    class="bg-rose-600 hover:bg-rose-700 text-white font-bold text-[11px] px-2.5 py-1.5 rounded-lg shadow transition flex items-center gap-1">
              <span>🗑️ Hapus Data</span>
            </button>

            <button id="btn-rekap-icon-${safeGroupId}"
                    type="button"
                    onclick="RekapModule.toggleRekapGroup('${safeGroupId}')"
                    class="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center text-white transition ml-1">
              <i class="fa-solid fa-chevron-down text-xs"></i>
            </button>
          </div>
        </div>

        <div id="${safeGroupId}" class="hidden p-3 bg-slate-50 border-t border-slate-200 overflow-x-auto">
          <table class="w-full text-left border-collapse text-xs bg-white rounded-xl overflow-hidden border border-slate-200">
            <thead>
              <tr class="bg-slate-100 border-b border-slate-200 text-[10px] font-bold text-slate-600 uppercase">
                <th class="p-2.5 text-center w-10">NO</th>
                <th class="p-2.5">NAMA SISWA</th>
                <th class="p-2.5 text-center">NISN</th>
                <th class="p-2.5 text-center">NILAI AKHIR</th>
                <th class="p-2.5 text-center">PELANGGARAN</th>
                <th class="p-2.5 text-center">STATUS</th>
                <th class="p-2.5 text-center">AKSI</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 font-medium text-slate-700">
              ${rowsHtml}
            </tbody>
          </table>
        </div>
      `;

      containerData.appendChild(groupBox);
    });
  },

  async deleteGroupHasil(encodedKelas, encodedMapel, jumlahRecord) {
    const kelas = decodeURIComponent(encodedKelas);
    const mapel = decodeURIComponent(encodedMapel);

    const konfirmasi = confirm(
      `PERINGATAN PENGHAPUSAN MASSAL DATA NILAI!\n\n` +
      `Kelas          : ${kelas}\n` +
      `Mata Pelajaran : ${mapel}\n` +
      `Jumlah Data    : ${jumlahRecord} Siswa\n\n` +
      `Seluruh riwayat, status mengerjakan, & nilai ujian pada kelas dan mata pelajaran ini akan DIHAPUS PERMANEN dari database.\n` +
      `(Gunakan fitur ini untuk membersihkan data hasil Simulasi / Gladi Bersih sebelum ujian utama).\n\n` +
      `Apakah Anda yakin ingin menghapus semua data tersebut?`
    );

    if (!konfirmasi) return;

    try {
      const recordsToDelete = (this.currentHasilList || []).filter(h =>
        this.normalizeText(h.kelas) === this.normalizeText(kelas) &&
        this.normalizeText(h.mapel) === this.normalizeText(mapel)
      );

      const idsToDelete = recordsToDelete.map(h => h.id).filter(Boolean);
      if (idsToDelete.length === 0) {
        alert("Tidak ditemukan ID data yang dapat dihapus.");
        return;
      }

      if (typeof DB.deleteHasilUjianMassal === 'function') {
        await DB.deleteHasilUjianMassal(idsToDelete);
      } else {
        for (const id of idsToDelete) {
          await DB.deleteHasilUjian(id);
        }
      }

      alert(`Berhasil menghapus seluruh ${idsToDelete.length} data ujian untuk Kelas "${kelas}" - Mapel "${mapel}"!`);
      await this.renderRekapNilai();
      await this.refreshMonitoringData();
    } catch (err) {
      alert("Gagal menghapus data nilai kelas: " + err.message);
    }
  },

  async resetHasilSiswa(id, namaSiswa, mapel) {
    if (!id) {
      alert("ID hasil ujian tidak valid.");
      return;
    }

    const konfirmasi = confirm(
      `KONFIRMASI RESET UJIAN SISWA\n\n` +
      `Nama Siswa : ${namaSiswa}\n` +
      `Mata Ujian : ${mapel}\n\n` +
      `Nilai dan status ujian siswa ini akan DIHAPUS sehingga siswa dapat mengikuti ujian ulang dari awal.\n\n` +
      `Apakah Anda yakin ingin melanjutkan?`
    );

    if (!konfirmasi) return;

    try {
      await DB.deleteHasilUjian(id);
      alert(`Berhasil! Riwayat ujian "${namaSiswa}" untuk mapel "${mapel}" telah direset. Siswa kini dapat mengerjakan ujian ulang.`);
      
      await this.renderRekapNilai();
      await this.refreshMonitoringData();
    } catch (err) {
      alert("Gagal mereset hasil ujian: " + err.message);
    }
  },

  async resolvePenandatangan(filterMapel, filterKelas) {
    let namaGuruTtd = "Guru Mata Pelajaran";
    let nipGuruTtd = "-";

    if (State.currentUser && State.currentUser.role === 'guru') {
      return {
        nama: State.currentUser.nama_guru || namaGuruTtd,
        nip: State.currentUser.nip || nipGuruTtd
      };
    }

    try {
      const listGuru = (typeof GuruModule !== 'undefined' && Array.isArray(GuruModule.guruList) && GuruModule.guruList.length > 0)
        ? GuruModule.guruList
        : (Array.isArray(DB._cachedGuruList) && DB._cachedGuruList.length > 0 ? DB._cachedGuruList : await DB.fetchGuru());
      if (filterMapel !== 'ALL') {
        const targetM = this.normalizeText(filterMapel);
        const foundG = listGuru.find(g => {
          const pairsG = typeof GuruModule !== 'undefined' ? GuruModule.getGuruPairs({ ...g, role: 'guru' }) : [];
          return pairsG.some(p =>
            this.normalizeText(p.mapel) === targetM &&
            (filterKelas === 'ALL' || p.kelas === '*' || this.normalizeText(p.kelas) === this.normalizeText(filterKelas))
          );
        });
        if (foundG) {
          namaGuruTtd = foundG.nama_guru;
          nipGuruTtd = foundG.nip;
        }
      }
    } catch (e) {}

    return { nama: namaGuruTtd, nip: nipGuruTtd };
  },

  async printBeritaAcara(encodedKelas = null, encodedMapel = null) {
    const filterKelas = encodedKelas
      ? decodeURIComponent(encodedKelas).trim()
      : (document.getElementById('rekap-filter-kelas')?.value || 'ALL').trim();
    const filterMapel = encodedMapel
      ? decodeURIComponent(encodedMapel).trim()
      : (document.getElementById('rekap-filter-mapel')?.value || 'ALL').trim();

    if (filterKelas === 'ALL' || filterMapel === 'ALL') {
      alert("Silakan pilih spesifik Kelas dan Mata Pelajaran pada dropdown filter (atau klik tombol Berita Acara pada grup kelas) sebelum mencetak!");
      return;
    }

    const kepsek = await this.getKepalaSekolah();
    const kopUrl = this.getKopUrl();

    let matchedAllocations = [];
    if (typeof JadwalModule !== 'undefined') {
      if (!Array.isArray(JadwalModule.lastGeneratedAllocation) || JadwalModule.lastGeneratedAllocation.length === 0) {
        if (!State.schedules || State.schedules.length === 0) {
          State.schedules = await DB.fetchSchedules();
        }
        if (typeof JadwalModule.buildRoomAndSupervisorAllocation === 'function') {
          await JadwalModule.buildRoomAndSupervisorAllocation('ALL');
        }
      }

      const normKelas = this.normalizeText(filterKelas);
      const normMapel = this.normalizeText(filterMapel);
      matchedAllocations = (JadwalModule.lastGeneratedAllocation || []).filter(a =>
        this.normalizeText(a.kelas) === normKelas &&
        String(a.mapel || '').split('/').some(mPart => this.normalizeText(mPart) === normMapel)
      );
    }

    const siswaList = State.siswaList && State.siswaList.length > 0 ? State.siswaList : await DB.fetchSiswa();
    const pesertaKelasAll = siswaList
      .filter(s => String(s.status).toLowerCase() === 'aktif' && this.normalizeText(s.kelas) === this.normalizeText(filterKelas))
      .sort((a, b) => String(a.nama || '').localeCompare(String(b.nama || ''), 'id'));

    const hasilList = await this.fetchAndNormalizeHasil();
    const hasilPaketAll = hasilList.filter(h =>
      this.normalizeText(h.kelas) === this.normalizeText(filterKelas) &&
      this.normalizeText(h.mapel) === this.normalizeText(filterMapel)
    );

    const fallbackTtd = await this.resolvePenandatangan(filterMapel, filterKelas);
    const now = new Date();
    const defaultHariStr = now.toLocaleDateString('id-ID', { weekday: 'long' });
    const defaultTglStr = now.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });

    const roomSheets = matchedAllocations.length > 0
      ? matchedAllocations.map(alloc => ({
          ruangLabel: alloc.ruangLabel,
          tanggalFormatted: alloc.tanggalFormatted || `${defaultHariStr}, ${defaultTglStr}`,
          sesiWaktu: `${alloc.sesiLabel} (${alloc.jamMulai} - ${alloc.jamSelesai} WITA)`,
          students: (Array.isArray(alloc.students) && alloc.students.length > 0) ? alloc.students : pesertaKelasAll,
          pengawas1Nama: alloc.pengawas1Nama || fallbackTtd.nama,
          pengawas1Nip: (alloc.pengawas1Nip && alloc.pengawas1Nip !== '-') ? alloc.pengawas1Nip : '............................................',
          pengawas2Nama: alloc.pengawas2Nama || '..................................................',
          pengawas2Nip: (alloc.pengawas2Nip && alloc.pengawas2Nip !== '-') ? alloc.pengawas2Nip : '............................................'
        }))
      : [{
          ruangLabel: filterKelas,
          tanggalFormatted: `${defaultHariStr}, ${defaultTglStr}`,
          sesiWaktu: '-',
          students: pesertaKelasAll,
          pengawas1Nama: fallbackTtd.nama,
          pengawas1Nip: (fallbackTtd.nip && fallbackTtd.nip !== '-') ? fallbackTtd.nip : '............................................',
          pengawas2Nama: '..................................................',
          pengawas2Nip: '............................................'
        }];

    const pagesHtml = roomSheets.map((sheet, sheetIdx) => {
      const pesertaRuang = sheet.students || [];
      const roomKeys = new Set();
      pesertaRuang.forEach(s => {
        const k1 = String(s.id_siswa || '').trim().toUpperCase();
        const k2 = String(s.nisn || s.NISN || '').trim().toUpperCase();
        const k3 = String(s.nama || '').trim().toUpperCase();
        if (k1) roomKeys.add(k1);
        if (k2) roomKeys.add(k2);
        if (k3) roomKeys.add(k3);
      });

      const hasilRuang = matchedAllocations.length > 1
        ? hasilPaketAll.filter(h => {
            const hk1 = String(h.id_siswa || '').trim().toUpperCase();
            const hk2 = String(h.nisn || '').trim().toUpperCase();
            const hk3 = String(h.nama_siswa || '').trim().toUpperCase();
            return roomKeys.has(hk1) || roomKeys.has(hk2) || roomKeys.has(hk3);
          })
        : hasilPaketAll;

      const hadirIds = new Set();
      hasilRuang.forEach(h => {
        const hk1 = String(h.id_siswa || '').trim().toUpperCase();
        const hk2 = String(h.nisn || '').trim().toUpperCase();
        const hk3 = String(h.nama_siswa || '').trim().toUpperCase();
        if (hk1) hadirIds.add(hk1);
        if (hk2) hadirIds.add(hk2);
        if (hk3) hadirIds.add(hk3);
      });

      const tidakHadirList = pesertaRuang.filter(s => {
        const k1 = String(s.id_siswa || '').trim().toUpperCase();
        const k2 = String(s.nisn || s.NISN || '').trim().toUpperCase();
        const k3 = String(s.nama || '').trim().toUpperCase();
        return !hadirIds.has(k1) && !hadirIds.has(k2) && !hadirIds.has(k3);
      });

      const jmlTerdaftar = pesertaRuang.length;
      const jmlTidakHadir = tidakHadirList.length;
      const jmlHadir = Math.max(0, jmlTerdaftar - jmlTidakHadir);
      const pelanggarList = hasilRuang.filter(h => h.status_selesai === 'DIDISKUALIFIKASI' || Number(h.jumlah_pelanggaran) > 0);

      const tidakHadirText = tidakHadirList.length > 0
        ? tidakHadirList.map((s, i) => `${i + 1}. ${s.nama} (NISN: ${s.nisn || s.NISN || '-'})`).join('<br>')
        : 'Nihil (Seluruh peserta hadir mengikuti ujian)';

      const catatanPelanggaran = pelanggarList.length > 0
        ? `Terdapat ${pelanggarList.length} peserta tercatat melanggar tata tertib keamanan CBT (${pelanggarList.map(p => `${p.nama_siswa}: ${p.status_selesai}`).join('; ')}).`
        : 'Pelaksanaan ujian berjalan dengan tertib, aman, dan lancar tanpa kendala teknis yang berarti.';

      return `
        <div class="${sheetIdx > 0 ? 'page-break' : ''}">
          <div class="mb-3 border-b-4 border-double border-slate-900 pb-2 text-center">
            <img src="${kopUrl}" alt="Kop Surat SMKN 1 Wakatobi" class="w-full max-h-28 object-contain mx-auto"
                 onerror="this.style.display='none';">
          </div>

          <div class="text-center mb-4">
            <h4 class="font-bold text-sm uppercase underline tracking-wide">BERITA ACARA PELAKSANAAN UJIAN SUMATIF BERBASIS KOMPUTER (CBT)</h4>
            <p class="text-xs mt-0.5 font-semibold">SMK NEGERI 1 WAKATOBI &bull; TAHUN AJARAN 2026/2027</p>
          </div>

          <p class="text-justify text-xs mb-3">
            Pada hari/tanggal <strong>${sheet.tanggalFormatted}</strong>${sheet.sesiWaktu !== '-' ? ` sesi <strong>${sheet.sesiWaktu}</strong>` : ''}, telah diselenggarakan Ujian Sumatif Berbasis Komputer (<em>Computer Based Test</em>) di <strong>SMK Negeri 1 Wakatobi</strong> dengan rincian sebagai berikut:
          </p>

          <table class="w-full text-xs mb-3">
            <tr><td class="py-0.5 w-48">1. Satuan Pendidikan</td><td class="w-4">:</td><td class="font-bold">SMK Negeri 1 Wakatobi</td></tr>
            <tr><td class="py-0.5">2. Ruang Ujian</td><td>:</td><td class="font-bold">${sheet.ruangLabel}</td></tr>
            <tr><td class="py-0.5">3. Mata Pelajaran</td><td>:</td><td class="font-bold">${filterMapel}</td></tr>
            <tr><td class="py-0.5">4. Kelas / Rombel</td><td>:</td><td class="font-bold">${filterKelas}</td></tr>
            <tr><td class="py-0.5">5. Jumlah Peserta Terdaftar</td><td>:</td><td><strong>${jmlTerdaftar}</strong> orang</td></tr>
            <tr><td class="py-0.5">6. Jumlah Peserta Hadir</td><td>:</td><td><strong>${jmlHadir}</strong> orang</td></tr>
            <tr><td class="py-0.5">7. Jumlah Peserta Tidak Hadir</td><td>:</td><td><strong>${jmlTidakHadir}</strong> orang</td></tr>
          </table>

          <div class="mb-2.5">
            <p class="font-bold text-xs mb-1">Daftar Peserta Tidak Hadir:</p>
            <div class="border border-slate-400 rounded p-2 text-xs bg-slate-50">${tidakHadirText}</div>
          </div>

          <div class="mb-4">
            <p class="font-bold text-xs mb-1">Catatan Selama Pelaksanaan Ujian:</p>
            <div class="border border-slate-400 rounded p-2 text-xs min-h-[44px]">${catatanPelanggaran}</div>
          </div>

          <p class="text-justify text-xs mb-4">
            Demikian Berita Acara ini dibuat dengan sesungguhnya untuk dipergunakan sebagaimana mestinya.
          </p>

          <div class="ttd-section">
            <div class="ttd-pengawas-row">
              <div class="ttd-box">
                Pengawas Ruang 1,
                <div class="ttd-space"></div>
                <strong><u>${sheet.pengawas1Nama}</u></strong><br>
                NIP. ${sheet.pengawas1Nip}
              </div>
              <div class="ttd-box">
                Pengawas Ruang 2,
                <div class="ttd-space"></div>
                <strong><u>${sheet.pengawas2Nama}</u></strong><br>
                NIP. ${sheet.pengawas2Nip}
              </div>
            </div>

            <div class="ttd-kepsek-center">
              <div class="ttd-box-center">
                Mengetahui,<br>
                Kepala SMK Negeri 1 Wakatobi,
                <div class="ttd-space"></div>
                <strong><u>${kepsek.nama}</u></strong><br>
                NIP. ${kepsek.nip}
              </div>
            </div>
          </div>
        </div>
      `;
    }).join('');

    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      alert("Pop-up diblokir oleh browser! Izinkan pop-up untuk mencetak Berita Acara.");
      return;
    }

    const html = `
      <!DOCTYPE html>
      <html lang="id">
      <head>
        <meta charset="UTF-8">
        <title>BERITA ACARA UJIAN - ${filterMapel} (${filterKelas})</title>
        <script src="https://cdn.tailwindcss.com"></script>
        <style>
          @page { size: A4 portrait; margin: 12mm; }
          @media print { .page-break { page-break-before: always; } }
          body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; font-size: 11px; line-height: 1.45; }
          .ttd-section { width: 100%; margin-top: 14px; page-break-inside: avoid; }
          .ttd-pengawas-row { width: 100%; display: flex; justify-content: space-between; padding: 0 24px; box-sizing: border-box; }
          .ttd-box { width: 235px; text-align: left; font-size: 10.5px; line-height: 1.35; }
          .ttd-kepsek-center { width: 100%; margin-top: 10px; display: flex; justify-content: center; }
          .ttd-box-center { width: 260px; text-align: center; font-size: 10.5px; line-height: 1.35; }
          .ttd-space { height: 42px; }
        </style>
      </head>
      <body class="p-3 bg-white" onload="setTimeout(function(){ window.print(); }, 400)">
        ${pagesHtml}
      </body>
      </html>
    `;
    printWindow.document.write(html);
    printWindow.document.close();
  },

  async exportPDF(encodedKelas = null, encodedMapel = null) {
    const filterKelas = encodedKelas
      ? decodeURIComponent(encodedKelas).trim()
      : (document.getElementById('rekap-filter-kelas')?.value || 'ALL').trim();
    const filterMapel = encodedMapel
      ? decodeURIComponent(encodedMapel).trim()
      : (document.getElementById('rekap-filter-mapel')?.value || 'ALL').trim();

    let listToPrint = this.currentHasilList && this.currentHasilList.length > 0
      ? this.currentHasilList
      : await this.fetchAndNormalizeHasil();
    listToPrint = listToPrint.filter(h => h.status_selesai !== 'MENGERJAKAN');

    if (State.currentUser && State.currentUser.role === 'guru') {
      listToPrint = listToPrint.filter(h => this.isAllowedForCurrentUser(h.mapel, h.kelas));
    }

    if (filterKelas !== 'ALL') {
      listToPrint = listToPrint.filter(h => this.normalizeText(h.kelas) === this.normalizeText(filterKelas));
    }
    if (filterMapel !== 'ALL') {
      listToPrint = listToPrint.filter(h => this.normalizeText(h.mapel) === this.normalizeText(filterMapel));
    }

    if (listToPrint.length === 0) {
      alert("Tidak ada data hasil ujian yang sudah selesai untuk dicetak!");
      return;
    }

    listToPrint = listToPrint.slice().sort((a, b) =>
      String(a.nama_siswa || '').localeCompare(String(b.nama_siswa || ''), 'id')
    );

    const ttd = await this.resolvePenandatangan(filterMapel, filterKelas);
    const kepsek = await this.getKepalaSekolah();
    const kopUrl = this.getKopUrl();
    const tglSekarang = new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });

    const printWindow = window.open('', '_blank');

    let printHtml = `
      <!DOCTYPE html>
      <html lang="id">
      <head>
        <meta charset="UTF-8">
        <title>REKAPITULASI HASIL UJIAN CBT - SMKN 1 WAKATOBI</title>
        <script src="https://cdn.tailwindcss.com"></script>
        <style>
          @page { size: A4 portrait; margin: 10mm; }
          body { font-family: 'Inter', sans-serif; color: #1e293b; }
        </style>
      </head>
      <body class="p-4 bg-white" onload="window.print()">
        
        <div class="mb-4 border-b-4 border-double border-slate-800 pb-2 text-center">
          <img src="${kopUrl}" alt="Kop Surat SMKN 1 Wakatobi" class="w-full max-h-32 object-contain mx-auto" 
               onerror="this.style.display='none'; document.getElementById('fallback-header').style.display='block';">
          
          <div id="fallback-header" class="hidden text-center">
            <h1 class="font-extrabold text-sm uppercase text-slate-900 tracking-wide">PEMERINTAH PROVINSI SULAWESI TENGGARA</h1>
            <h2 class="font-bold text-base uppercase text-slate-900">DINAS PENDIDIKAN DAN KEBUDAYAAN</h2>
            <h3 class="font-black text-lg uppercase text-blue-900">SMK NEGERI 1 WAKATOBI</h3>
            <p class="text-[10px] text-slate-600 italic">Desa Numana, Kec. Wangi-Wangi Selatan, Kab. Wakatobi, Sulawesi Tenggara</p>
          </div>
        </div>

        <div class="text-center mb-4">
          <h4 class="font-bold text-sm uppercase underline">REKAPITULASI NILAI UJIAN SUMATIF COMPUTER BASED TEST (CBT)</h4>
          <p class="text-xs text-slate-600 mt-1">
            Mata Pelajaran: <strong>${filterMapel === 'ALL' ? 'Semua Mata Pelajaran' : filterMapel}</strong> | 
            Kelas: <strong>${filterKelas === 'ALL' ? 'Semua Kelas' : filterKelas}</strong>
          </p>
        </div>

        <table class="w-full text-left border-collapse border border-slate-300 text-xs mb-6">
          <thead>
            <tr class="bg-slate-100 text-[11px] font-bold text-slate-800 uppercase border-b border-slate-300">
              <th class="p-2 border border-slate-300 text-center w-8">NO</th>
              <th class="p-2 border border-slate-300 text-center">NAMA SISWA</th>
              <th class="p-2 border border-slate-300 text-center">NISN</th>
              <th class="p-2 border border-slate-300 text-center">NILAI AKHIR</th>
              <th class="p-2 border border-slate-300 text-center">STATUS</th>
            </tr>
          </thead>
          <tbody>
    `;

    listToPrint.forEach((h, idx) => {
      const nisnSiswa = h.nisn || h.NISN || h.siswa?.NISN || h.siswa?.nisn || '-';
      printHtml += `
        <tr class="border-b border-slate-200">
          <td class="p-2 border border-slate-300 text-center font-bold">${idx + 1}</td>
          <td class="p-2 border border-slate-300 font-bold">${h.nama_siswa}</td>
          <td class="p-2 border border-slate-300 text-center font-semibold">${nisnSiswa}</td>
          <td class="p-2 border border-slate-300 text-center font-extrabold text-sm">${h.nilai}</td>
          <td class="p-2 border border-slate-300 text-center font-bold text-[10px]">${h.status_selesai}</td>
        </tr>
      `;
    });

    printHtml += `
          </tbody>
        </table>

        <div class="flex justify-between items-end text-xs pt-4">
          <div class="text-left w-56">
            <p>Mengetahui,</p>
            <p class="font-bold">Kepala SMK Negeri 1 Wakatobi</p>
            <div class="h-16"></div>
            <p class="font-bold underline">${kepsek.nama}</p>
            <p class="text-[10px] text-slate-500">NIP. ${kepsek.nip}</p>
          </div>

          <div class="text-left w-64">
            <p>Wangi-Wangi, ${tglSekarang}</p>
            <p class="font-bold">Guru Mata Pelajaran</p>
            <div class="h-16"></div>
            <p class="font-bold underline">${ttd.nama}</p>
            <p class="text-[10px] text-slate-500">NIP. ${ttd.nip}</p>
          </div>
        </div>
      </body>
      </html>
    `;

    printWindow.document.write(printHtml);
    printWindow.document.close();
  }
};

window.RekapModule = RekapModule;

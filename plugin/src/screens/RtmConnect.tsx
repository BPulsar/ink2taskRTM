/**
 * Remember The Milk login + "undo last sync", shown in Sync Settings when the
 * RTM profile is active.
 *
 * Login is RTM's desktop flow: get a frob, show the approval URL as a QR code,
 * the user approves on their phone, then we trade the frob for a token. The
 * Supernote never has to type anything, which matters because plugin text
 * fields can't paste.
 *
 * The QR code is drawn with plain Views (one per run of dark modules per row),
 * so it needs no image or SVG support from the plugin host.
 */
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {View, Text, Pressable, StyleSheet, ActivityIndicator} from 'react-native';
import qrcode from 'qrcode-generator';
import {setActiveToken, activeProfileOf, type Ink2TaskConfig} from '../utils/config';
import {
  loadRtmAuth,
  rtmStartLogin,
  rtmFinishLogin,
  rtmLogout,
  rtmUndoableCount,
  rtmUndoLastSync,
} from '../api/rtm';
import {ensureInternet} from '../utils/permissions';
import {friendlyErrorMessage} from '../utils/sdk';

type Props = {
  config: Ink2TaskConfig;
  /** Applies AND saves a config change. */
  onConfig: (next: Ink2TaskConfig) => Promise<void>;
};

export function QrCode({text, size}: {text: string; size: number}) {
  const rows = useMemo(() => {
    const qr = qrcode(0, 'L');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const out: {start: number; len: number}[][] = [];
    for (let r = 0; r < n; r++) {
      const runs: {start: number; len: number}[] = [];
      let c = 0;
      while (c < n) {
        if (qr.isDark(r, c)) {
          const start = c;
          while (c < n && qr.isDark(r, c)) c++;
          runs.push({start, len: c - start});
        } else {
          c++;
        }
      }
      out.push(runs);
    }
    return {n, out};
  }, [text]);
  const quiet = 4; // the white border scanners need, in modules
  const cell = Math.max(2, Math.floor(size / (rows.n + quiet * 2)));
  const full = cell * (rows.n + quiet * 2);
  return (
    <View style={{width: full, height: full, backgroundColor: '#ffffff', padding: cell * quiet}}>
      {rows.out.map((runs, r) => (
        <View key={r} style={{height: cell, width: cell * rows.n}}>
          {runs.map(run => (
            <View
              key={run.start}
              style={{
                position: 'absolute',
                left: run.start * cell,
                width: run.len * cell,
                height: cell,
                backgroundColor: '#000000',
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

export default function RtmConnect({config, onConfig}: Props) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState<{frob: string; url: string} | null>(null);
  const [user, setUser] = useState<string | null>(null);
  const [undoCount, setUndoCount] = useState(0);

  const refresh = useCallback(async () => {
    const auth = await loadRtmAuth().catch(() => null);
    setUser(auth ? auth.fullname || auth.username : null);
    setUndoCount(await rtmUndoableCount().catch(() => 0));
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const marker = activeProfileOf(config).token || '';
  // config.json says "connected" but the private token file is gone (e.g. wiped
  // by a reinstall): show it honestly as not connected.
  const connected = !!user && marker.startsWith('rtm:');

  const start = useCallback(async () => {
    setBusy(true);
    setMessage('');
    try {
      const net = await ensureInternet();
      if (!net.ok) throw new Error(net.message);
      setPending(await rtmStartLogin());
    } catch (e: any) {
      setMessage(friendlyErrorMessage(e?.message || 'Could not start the login.'));
    } finally {
      setBusy(false);
    }
  }, []);

  const finish = useCallback(async () => {
    if (!pending) return;
    setBusy(true);
    setMessage('');
    try {
      const auth = await rtmFinishLogin(pending.frob);
      await onConfig(setActiveToken(config, `rtm:${auth.username}`));
      setPending(null);
      await refresh();
      setMessage(`Connected as ${auth.fullname || auth.username}. Now choose a list below.`);
    } catch (e: any) {
      setMessage(e?.message || 'Login failed.');
    } finally {
      setBusy(false);
    }
  }, [pending, config, onConfig, refresh]);

  const disconnect = useCallback(async () => {
    setBusy(true);
    try {
      await rtmLogout();
      await onConfig(setActiveToken(config, ''));
      setPending(null);
      await refresh();
      setMessage('Disconnected. You can also revoke access on rememberthemilk.com under Settings, Apps.');
    } finally {
      setBusy(false);
    }
  }, [config, onConfig, refresh]);

  const undo = useCallback(async () => {
    setBusy(true);
    setMessage('');
    try {
      const {undone, failed} = await rtmUndoLastSync();
      await refresh();
      setMessage(
        `Undid ${undone} change${undone === 1 ? '' : 's'} in Remember The Milk` +
          (failed ? ` (${failed} could not be undone)` : '') +
          '. Tap Sync tasks to redraw the page.',
      );
    } catch (e: any) {
      setMessage(friendlyErrorMessage(e?.message || 'Undo failed.'));
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  return (
    <View>
      <Text style={styles.stepLabel}>Connect Remember The Milk</Text>
      {connected ? (
        <>
          <Text style={styles.connected}>✓ Connected as {user}</Text>
          <View style={styles.row}>
            <Pressable style={styles.button} disabled={busy || undoCount === 0} onPress={undo}>
              <Text style={[styles.buttonText, undoCount === 0 && styles.disabledText]}>
                UNDO LAST SYNC{undoCount ? ` (${undoCount})` : ''}
              </Text>
            </Pressable>
            <Pressable style={styles.button} disabled={busy} onPress={disconnect}>
              <Text style={styles.buttonText}>DISCONNECT</Text>
            </Pressable>
          </View>
          <Text style={styles.hint}>
            Undo reverts what the most recent sync changed in Remember The Milk (completed
            and newly added tasks).
          </Text>
        </>
      ) : pending ? (
        <>
          <Text style={styles.hint}>
            1. Scan this code with your phone and log in to Remember The Milk.{'\n'}
            2. Tap "OK, I'll allow it".{'\n'}
            3. Come back here and tap I'VE ALLOWED IT.
          </Text>
          <View style={styles.qrWrap}>
            <QrCode text={pending.url} size={360} />
          </View>
          <View style={styles.row}>
            <Pressable style={styles.button} disabled={busy} onPress={finish}>
              <Text style={styles.buttonText}>I'VE ALLOWED IT</Text>
            </Pressable>
            <Pressable style={styles.button} disabled={busy} onPress={() => setPending(null)}>
              <Text style={styles.buttonText}>CANCEL</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <Pressable style={styles.wide} disabled={busy} onPress={start}>
            <Text style={styles.buttonText}>CONNECT REMEMBER THE MILK</Text>
          </Pressable>
          <Text style={styles.hint}>
            Shows a QR code. You approve on your phone, nothing to type here.{'\n'}
            Needs rtm-keys.json (your RTM API key) in MyStyle/Ink2Task/ first.
          </Text>
        </>
      )}
      {busy && <ActivityIndicator style={{marginTop: 8}} />}
      {!!message && <Text style={styles.message}>{message}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  stepLabel: {fontSize: 18, fontWeight: '700', color: '#000000', marginTop: 16, marginBottom: 6},
  connected: {fontSize: 18, color: '#000000', marginBottom: 8},
  row: {flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4},
  button: {borderWidth: 2, borderColor: '#000000', paddingVertical: 10, paddingHorizontal: 14},
  wide: {borderWidth: 2, borderColor: '#000000', paddingVertical: 12, alignItems: 'center'},
  buttonText: {fontSize: 17, fontWeight: '700', color: '#000000'},
  disabledText: {color: '#aaaaaa'},
  hint: {fontSize: 15, color: '#555555', marginTop: 6},
  message: {fontSize: 16, color: '#000000', marginTop: 10},
  qrWrap: {alignItems: 'center', marginVertical: 12},
});

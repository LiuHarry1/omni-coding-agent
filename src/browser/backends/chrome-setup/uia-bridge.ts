/**
 * Windows UI Automation primitives for the Chrome setup flow: read a window's
 * accessibility tree, act on one element, front a window, press a key.
 *
 * All decisions live in TypeScript (`chromium-ui.ts`, `remote-debugging.ts`).
 * This file only hosts a small C# class that PowerShell compiles once per
 * process; it reads one tab-separated request per stdin line and answers with
 * one JSON line. Element ids stay valid until `release`.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

export interface UiaNode {
  id: number
  controlType: string
  className: string
  name: string | null
  value: string | null
  actions: string[]
  enabled: boolean | null
  focused: boolean
  offscreen: boolean
  rect: [number, number, number, number] | null
  depth: number
  /** Below a UIA `Document`: renderer-owned, never browser chrome. */
  inWebContent: boolean
}

export interface TopWindow {
  hwnd: number
  pid: number
  className: string
  title: string
  minimized: boolean
}

const BRIDGE_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class ChromeSetupBridge {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

  const uint KEYEVENTF_KEYUP = 2;
  static readonly Dictionary<int, AutomationElement> elements = new Dictionary<int, AutomationElement>();
  static int nextId = 0;

  public static void Serve() {
    Console.InputEncoding = new UTF8Encoding(false);
    var output = new System.IO.StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    output.AutoFlush = true;
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      var parts = line.Split('\t');
      string reply;
      try {
        reply = "{\"id\":" + parts[0] + ",\"ok\":true,\"result\":" + Dispatch(parts) + "}";
      } catch (Exception error) {
        reply = "{\"id\":" + parts[0] + ",\"ok\":false,\"error\":" + Str(error.GetType().Name + ": " + error.Message) + "}";
      }
      output.WriteLine(reply);
    }
  }

  static string Dispatch(string[] p) {
    switch (p[1]) {
      case "snapshot": return Snapshot(long.Parse(p[2]), p[3] == "native");
      case "invoke": ((InvokePattern)Element(p[2]).GetCurrentPattern(InvokePattern.Pattern)).Invoke(); return "true";
      case "toggle": ((TogglePattern)Element(p[2]).GetCurrentPattern(TogglePattern.Pattern)).Toggle(); return "true";
      case "toggleState": return Str(((TogglePattern)Element(p[2]).GetCurrentPattern(TogglePattern.Pattern)).Current.ToggleState.ToString());
      case "setValue": ((ValuePattern)Element(p[2]).GetCurrentPattern(ValuePattern.Pattern)).SetValue(Unescape(p[3])); return "true";
      case "focus": { var e = Element(p[2]); e.SetFocus(); return e.Current.HasKeyboardFocus ? "true" : "false"; }
      case "release": {
        if (p.Length < 3 || p[2] == "") { elements.Clear(); return "true"; }
        foreach (var id in p[2].Split(',')) elements.Remove(int.Parse(id));
        return "true";
      }
      case "windows": return Windows();
      case "foreground": return GetForegroundWindow().ToInt64().ToString(CultureInfo.InvariantCulture);
      case "front": { bool injected; bool fronted = FrontAssisted(new IntPtr(long.Parse(p[2])), out injected); return "{\"fronted\":" + B(fronted) + ",\"injected\":" + B(injected) + "}"; }
      case "key": return Key(new IntPtr(long.Parse(p[2])), p[3], p[4] == "ctrl");
      case "restore": { var h = new IntPtr(long.Parse(p[2])); bool was = IsIconic(h); if (was) ShowWindow(h, 9); return B(was); }
      case "minimize": ShowWindow(new IntPtr(long.Parse(p[2])), 7); return "true";
      default: throw new ArgumentException("unknown op " + p[1]);
    }
  }

  static AutomationElement Element(string id) {
    AutomationElement element;
    if (!elements.TryGetValue(int.Parse(id), out element)) throw new ArgumentException("unknown element " + id);
    return element;
  }

  static CacheRequest Request(TreeScope scope) {
    var request = new CacheRequest();
    request.TreeScope = scope;
    request.TreeFilter = Automation.ControlViewCondition;
    request.AutomationElementMode = AutomationElementMode.Full;
    request.Add(AutomationElement.ControlTypeProperty);
    request.Add(AutomationElement.NameProperty);
    request.Add(AutomationElement.ClassNameProperty);
    request.Add(AutomationElement.IsEnabledProperty);
    request.Add(AutomationElement.IsOffscreenProperty);
    request.Add(AutomationElement.HasKeyboardFocusProperty);
    request.Add(AutomationElement.BoundingRectangleProperty);
    request.Add(ValuePattern.ValueProperty);
    request.Add(InvokePattern.Pattern);
    request.Add(TogglePattern.Pattern);
    request.Add(SelectionItemPattern.Pattern);
    request.Add(ExpandCollapsePattern.Pattern);
    request.Add(ValuePattern.Pattern);
    request.Add(RangeValuePattern.Pattern);
    return request;
  }

  // native: one level per fetch and never below a Document, so a stalled
  // renderer cannot hide browser chrome. Otherwise the whole subtree at once.
  static string Snapshot(long hwnd, bool native) {
    var root = AutomationElement.FromHandle(new IntPtr(hwnd));
    var json = new StringBuilder("[");
    int budget = 5000;
    if (native) {
      var level = Request(TreeScope.Element | TreeScope.Children);
      WalkNative(root.GetUpdatedCache(level), level, 0, json, ref budget);
    } else {
      WalkCached(root.GetUpdatedCache(Request(TreeScope.Subtree)), 0, false, json, ref budget);
    }
    if (json[json.Length - 1] == ',') json.Length--;
    return json.Append(']').ToString();
  }

  static void WalkNative(AutomationElement element, CacheRequest level, int depth, StringBuilder json, ref int budget) {
    if (depth > 25) return;
    if (budget-- <= 0) throw new InvalidOperationException("the native UIA tree exceeded the element budget");
    string type = Emit(element, depth, false, json);
    if (type == "Document") return;
    foreach (AutomationElement child in element.CachedChildren) {
      WalkNative(child.GetUpdatedCache(level), level, depth + 1, json, ref budget);
    }
  }

  static void WalkCached(AutomationElement element, int depth, bool inWeb, StringBuilder json, ref int budget) {
    if (depth > 25 || budget-- <= 0) return;
    string type = Emit(element, depth, inWeb, json);
    foreach (AutomationElement child in element.CachedChildren) {
      WalkCached(child, depth + 1, inWeb || type == "Document", json, ref budget);
    }
  }

  static bool Has(AutomationElement element, AutomationPattern pattern) {
    object found;
    return element.TryGetCachedPattern(pattern, out found);
  }

  static string Emit(AutomationElement element, int depth, bool inWeb, StringBuilder json) {
    var current = element.Cached;
    string type = current.ControlType.ProgrammaticName.Replace("ControlType.", "");
    var actions = new List<string>();
    if (Has(element, InvokePattern.Pattern)) actions.Add("invoke");
    if (Has(element, TogglePattern.Pattern)) actions.Add("toggle");
    if (Has(element, SelectionItemPattern.Pattern)) actions.Add("select");
    if (Has(element, ExpandCollapsePattern.Pattern)) actions.Add("expand");
    if (Has(element, ValuePattern.Pattern) || Has(element, RangeValuePattern.Pattern)) actions.Add("set_value");
    object rawValue = element.GetCachedPropertyValue(ValuePattern.ValueProperty, true);
    string value = rawValue as string;
    string name = current.Name;
    bool hasContent = !string.IsNullOrWhiteSpace(name) || !string.IsNullOrWhiteSpace(value);
    if (actions.Count == 0 && !hasContent) return type;
    int id = nextId++;
    elements[id] = element;
    var r = current.BoundingRectangle;
    string rect = (r.IsEmpty || r.Width <= 0 || r.Height <= 0) ? "null"
      : "[" + (int)r.Left + "," + (int)r.Top + "," + (int)r.Right + "," + (int)r.Bottom + "]";
    json.Append("{\"id\":").Append(id)
      .Append(",\"controlType\":").Append(Str(type))
      .Append(",\"className\":").Append(Str(current.ClassName ?? ""))
      .Append(",\"name\":").Append(string.IsNullOrWhiteSpace(name) ? "null" : Str(name))
      .Append(",\"value\":").Append(string.IsNullOrWhiteSpace(value) ? "null" : Str(value))
      .Append(",\"actions\":[").Append(string.Join(",", actions.ConvertAll(Str).ToArray())).Append("]")
      .Append(",\"enabled\":").Append(B(current.IsEnabled))
      .Append(",\"focused\":").Append(B(current.HasKeyboardFocus))
      .Append(",\"offscreen\":").Append(B(current.IsOffscreen))
      .Append(",\"rect\":").Append(rect)
      .Append(",\"depth\":").Append(depth)
      .Append(",\"inWebContent\":").Append(B(inWeb))
      .Append("},");
    return type;
  }

  static string Windows() {
    var json = new StringBuilder("[");
    EnumWindows((hwnd, lParam) => {
      if (!IsWindowVisible(hwnd)) return true;
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      var cls = new StringBuilder(256);
      GetClassName(hwnd, cls, cls.Capacity);
      var title = new StringBuilder(1024);
      GetWindowText(hwnd, title, title.Capacity);
      json.Append("{\"hwnd\":").Append(hwnd.ToInt64())
        .Append(",\"pid\":").Append(pid)
        .Append(",\"className\":").Append(Str(cls.ToString()))
        .Append(",\"title\":").Append(Str(title.ToString()))
        .Append(",\"minimized\":").Append(B(IsIconic(hwnd)))
        .Append("},");
      return true;
    }, IntPtr.Zero);
    if (json[json.Length - 1] == ',') json.Length--;
    return json.Append(']').ToString();
  }

  // cua-driver input/inject.rs: force_foreground_attached + force_foreground_assisted.
  static bool FrontAttached(IntPtr target) {
    var current = GetForegroundWindow();
    if (current == target) return true;
    uint mine = GetCurrentThreadId();
    uint pid;
    uint theirs = GetWindowThreadProcessId(current, out pid);
    bool attached = theirs != 0 && theirs != mine;
    if (attached) AttachThreadInput(mine, theirs, true);
    SetForegroundWindow(target);
    if (attached) AttachThreadInput(mine, theirs, false);
    return GetForegroundWindow() == target;
  }

  static bool FrontAssisted(IntPtr target, out bool injected) {
    injected = false;
    if (FrontAttached(target)) return true;
    const byte VK_NONAME = 0xFC;
    keybd_event(VK_NONAME, 0, 0, UIntPtr.Zero);
    keybd_event(VK_NONAME, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    injected = true;
    for (int i = 0; i < 3; i++) {
      if (FrontAttached(target)) return true;
      Thread.Sleep(25);
    }
    return false;
  }

  // cua-driver input/keyboard.rs send_key_synthesized: front the exact window,
  // press, let the browser read it, then restore the prior foreground window.
  static string Key(IntPtr target, string key, bool ctrl) {
    byte vk;
    if (key == "enter") vk = 0x0D;
    else if (key == "w") vk = 0x57;
    else throw new ArgumentException("unsupported key " + key);
    var prior = GetForegroundWindow();
    bool injected;
    if (!FrontAssisted(target, out injected) || GetForegroundWindow() != target)
      throw new InvalidOperationException("Windows refused to bring the exact browser window to the foreground for key delivery");
    const byte VK_CONTROL = 0x11;
    if (ctrl) keybd_event(VK_CONTROL, (byte)MapVirtualKey(VK_CONTROL, 0), 0, UIntPtr.Zero);
    keybd_event(vk, (byte)MapVirtualKey(vk, 0), 0, UIntPtr.Zero);
    keybd_event(vk, (byte)MapVirtualKey(vk, 0), KEYEVENTF_KEYUP, UIntPtr.Zero);
    if (ctrl) keybd_event(VK_CONTROL, (byte)MapVirtualKey(VK_CONTROL, 0), KEYEVENTF_KEYUP, UIntPtr.Zero);
    Thread.Sleep(120);
    bool restored = true;
    if (prior != IntPtr.Zero && prior != target) restored = FrontAssisted(prior, out injected);
    return "{\"restored\":" + B(restored) + "}";
  }

  static string B(bool value) { return value ? "true" : "false"; }

  static string Unescape(string text) {
    return text.Replace("\\t", "\t").Replace("\\n", "\n").Replace("\\\\", "\\");
  }

  static string Str(string text) {
    var s = new StringBuilder("\"");
    foreach (char c in text) {
      if (c == '"') s.Append("\\\"");
      else if (c == '\\') s.Append("\\\\");
      else if (c < 0x20) s.Append("\\u").Append(((int)c).ToString("x4"));
      else s.Append(c);
    }
    return s.Append('"').ToString();
  }
}
`

/**
 * Passed as `-EncodedCommand`, which execution policy does not govern (it
 * covers script files only). Constrained Language Mode forbids `Add-Type`, so
 * it is reported up front instead of as a compile failure.
 */
const HOST_SCRIPT = (sourcePath: string) =>
  [
    "$ErrorActionPreference = 'Stop'",
    "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {",
    '  Write-Error "PowerShell runs in $($ExecutionContext.SessionState.LanguageMode) mode, which forbids Add-Type"',
    '}',
    `$source = [IO.File]::ReadAllText('${sourcePath.replace(/'/g, "''")}')`,
    'Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase -TypeDefinition $source',
    '[ChromeSetupBridge]::Serve()',
  ].join('\n')

function escapeArg(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n')
}

/**
 * UI Automation cannot run on this machine (no PowerShell, a locked-down
 * language mode, or a failed compile). Callers fall back to asking the user.
 */
export class UiaUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UiaUnavailableError'
  }
}

/** One long-lived PowerShell host; elements live until `release`. */
export class UiaBridge {
  private child: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >()
  private nextId = 1
  private buffer = ''
  /** Set once a host died before it ever answered; no host is started again. */
  private unavailable: UiaUnavailableError | null = null
  private answered = false

  private start(): ChildProcessWithoutNullStreams {
    if (this.unavailable) throw this.unavailable
    if (this.child) return this.child
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-setup-'))
    const source = path.join(dir, 'ChromeSetupBridge.cs')
    fs.writeFileSync(source, BRIDGE_SOURCE, 'utf8')
    const encoded = Buffer.from(HOST_SCRIPT(source), 'utf16le').toString(
      'base64',
    )
    this.answered = false
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    child.on('error', err => {
      this.unavailable = new UiaUnavailableError(
        `Windows UI Automation host could not start: ${err.message}`,
      )
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onData(chunk))
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000)
    })
    child.on('close', code => {
      if (this.child === child) this.child = null
      const detail = `Windows UI Automation host exited (${code}): ${stderr.trim()}`
      if (!this.answered) this.unavailable ??= new UiaUnavailableError(detail)
      const err = this.unavailable ?? new Error(detail)
      for (const waiter of this.pending.values()) waiter.reject(err)
      this.pending.clear()
      fs.rmSync(dir, { recursive: true, force: true })
    })
    this.child = child
    return child
  }

  /** An idle host must not keep the agent process alive. */
  private hold(active: boolean): void {
    const child = this.child
    if (!child) return
    for (const handle of [
      child,
      child.stdin,
      child.stdout,
      child.stderr,
    ] as Array<{
      ref?: () => void
      unref?: () => void
    }>) {
      if (active) handle.ref?.()
      else handle.unref?.()
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line.startsWith('{')) continue
      const reply = JSON.parse(line) as {
        id: number
        ok: boolean
        result?: unknown
        error?: string
      }
      this.answered = true
      const waiter = this.pending.get(reply.id)
      if (!waiter) continue
      this.pending.delete(reply.id)
      if (this.pending.size === 0) this.hold(false)
      if (reply.ok) waiter.resolve(reply.result)
      else waiter.reject(new Error(reply.error ?? 'UI Automation call failed'))
    }
  }

  private call<T>(op: string, ...args: Array<string | number>): Promise<T> {
    let child: ChildProcessWithoutNullStreams
    try {
      child = this.start()
    } catch (err) {
      return Promise.reject(err)
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
      })
      this.hold(true)
      child.stdin.write(
        [String(id), op, ...args.map(arg => escapeArg(String(arg)))].join(
          '\t',
        ) + '\n',
      )
    })
  }

  /** `native` reads browser chrome only and never descends into a page. */
  snapshot(hwnd: number, scope: 'native' | 'full'): Promise<UiaNode[]> {
    return this.call('snapshot', hwnd, scope)
  }
  invoke(id: number): Promise<void> {
    return this.call('invoke', id)
  }
  toggle(id: number): Promise<void> {
    return this.call('toggle', id)
  }
  toggleState(id: number): Promise<'On' | 'Off' | 'Indeterminate'> {
    return this.call('toggleState', id)
  }
  setValue(id: number, value: string): Promise<void> {
    return this.call('setValue', id, value)
  }
  /** True when the element reports keyboard focus afterwards. */
  focus(id: number): Promise<boolean> {
    return this.call('focus', id)
  }
  /** Drop `ids` (every element when omitted) so the host can free them. */
  release(ids?: number[]): Promise<void> {
    if (ids && ids.length === 0) return Promise.resolve()
    return this.call('release', ids ? ids.join(',') : '')
  }
  /** Visible top-level windows in z-order, topmost first. */
  windows(): Promise<TopWindow[]> {
    return this.call('windows')
  }
  foreground(): Promise<number> {
    return this.call('foreground')
  }
  front(hwnd: number): Promise<{ fronted: boolean; injected: boolean }> {
    return this.call('front', hwnd)
  }
  /** Front `hwnd`, press the key, restore the prior foreground window. */
  key(
    hwnd: number,
    key: 'enter' | 'w',
    modifier: 'ctrl' | '' = '',
  ): Promise<{ restored: boolean }> {
    return this.call('key', hwnd, key, modifier)
  }

  /** Un-minimize `hwnd`; true when it was minimized. */
  restore(hwnd: number): Promise<boolean> {
    return this.call('restore', hwnd)
  }
  /** Minimize without activating anything. */
  minimize(hwnd: number): Promise<void> {
    return this.call('minimize', hwnd)
  }

  close(): void {
    this.child?.kill()
    this.child = null
  }
}

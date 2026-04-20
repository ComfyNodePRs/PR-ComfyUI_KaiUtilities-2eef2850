# KaiCivitaiLoRALoader 开发踩坑记录

> 记录本次 ComfyUI 自定义节点开发过程中遇到的问题、解决方案与经验教训。
> 日期：2026-04-20

---

## 目录

- [1. 并发编程](#1-并发编程)
- [2. Python 兼容性](#2-python-兼容性)
- [3. 安全性](#3-安全性)
- [4. 测试与 Mock](#4-测试与-mock)
- [5. 缓存设计](#5-缓存设计)
- [6. ComfyUI 集成](#6-comfyui-集成)
- [7. 前端开发](#7-前端开发)
- [8. 通用经验](#8-通用经验)

---

## 1. 并发编程

### 坑 1：asyncio Lock 清理位置错误（Critical）

**问题**：`finally: _fetching_locks.pop()` 放在 `async with lock:` 内部，导致：
- 请求 A 进入锁后，请求 B 在锁外等待
- A 完成后 `finally` 删除锁，B 获取的锁已从字典中移除
- 请求 C 到达时发现无锁，创建新锁 → 并发保护失效

**错误代码**：
```python
async with lock:
    try:
        result = await _do_fetch(...)
    finally:
        _fetching_locks.pop(file_hash, None)  # 错误：在 async with 内部
```

**正确做法**：锁永不清除（或加引用计数）。内存开销极小（一个 Lock 对象约 200 字节 × LoRA 文件数量）：
```python
# 原子创建锁
async with _fetching_locks_lock:
    if file_hash not in _fetching_locks:
        _fetching_locks[file_hash] = asyncio.Lock()
    lock = _fetching_locks[file_hash]

async with lock:
    result = await _do_fetch(...)  # 无 finally 清理
```

### 坑 2：锁创建非原子（Race Condition）

**问题**：两个并发请求可能同时通过 `_fetching_locks.get()` 得到 `None`，各自创建不同的 Lock。

**解决**：使用独立的锁保护字典操作：
```python
_fetching_locks_lock = asyncio.Lock()

async with _fetching_locks_lock:
    if file_hash not in _fetching_locks:
        _fetching_locks[file_hash] = asyncio.Lock()
```

### 坑 3：引用计数清理的引用计数器

**问题**：简单引用计数可能有问题——如果清理代码本身抛出异常，锁会泄露。

**解决**：在 `finally` 块中包装清理逻辑：
```python
try:
    async with lock:
        result = await _do_fetch(...)
finally:
    async with _fetching_locks_lock:
        _fetching_lock_refcounts[file_hash] -= 1
        if _fetching_lock_refcounts[file_hash] == 0:
            del _fetching_lock_refcounts[file_hash]
            del _fetching_locks[file_hash]
```

---

## 2. Python 兼容性

### 坑 4：Python 3.10 的 `datetime.fromisoformat`

**问题**：`datetime.fromisoformat("2024-01-01T00:00:00+00:00")` 在 Python 3.10 会抛出 `ValueError`。带时区偏移的支持是 Python 3.11 才加入的。

**错误代码**：
```python
dt = datetime.fromisoformat(fetched_at.replace("Z", "+00:00"))  # 3.10 不兼容
```

**解决**：使用 `strptime` 解析已知格式：
```python
if fetched_at.endswith("Z"):
    fetched_at = fetched_at[:-1]
dt = datetime.strptime(fetched_at, "%Y-%m-%dT%H:%M:%S")
dt = dt.replace(tzinfo=timezone.utc)
```

---

## 3. 安全性

### 坑 5：路径遍历防护不完整

**问题**：仅检查 hash 为十六进制不够，还需要：
1. 长度限制（SHA256 = 64 字符）
2. 使用 `os.path.realpath()` 解析符号链接
3. 使用 `startswith(cache_dir + os.sep)` 而非简单的字符串比较

**错误代码**：
```python
image_path = cache_manager.get_image_path(hash_val, index)
abs_image_path = os.path.abspath(image_path)  # 不解析符号链接
```

**正确做法**：
```python
# 验证格式 + 长度
if len(hash_val) != 64 or not all(c in "0123456789abcdefABCDEF" for c in hash_val):
    return web.json_response({"error": "Invalid hash"}, status=400)

# 解析符号链接后检查路径前缀
image_path = cache_manager.get_image_path(hash_val, index)
cache_dir = os.path.realpath(cache_manager.cache_dir)
abs_image_path = os.path.realpath(image_path)

if not abs_image_path.startswith(cache_dir + os.sep):
    return web.json_response({"error": "Forbidden"}, status=403)
```

### 坑 6：TOCTOU 竞态条件

**问题**：`os.path.exists()` 检查后、文件读取前，文件可能被删除或替换。

**解决**：不单独检查存在性，让 `FileResponse` 自行处理（或捕获异常）。

### 坑 7：文件名白名单校验

**问题**：HTTP 接口接收用户传入的 `lora_name` 参数，不能直接用于文件路径拼接。

**解决**：通过 ComfyUI 的 `folder_paths.get_filename_list("loras")` 获取合法文件列表，只接受列表内的文件名：
```python
allowed = folder_paths.get_filename_list("loras")
if lora_name not in allowed:
    return web.json_response({"error": "Invalid lora_name"}, status=400)
```

---

## 4. 测试与 Mock

### 坑 8：Lazy Import 导致 Mock 目标错误

**问题**：`cache_manager.py` 使用懒导入 `_import_compute_file_hash_sync()` 避免循环依赖：
```python
def _import_compute_file_hash_sync():
    from .civitai_client import compute_file_hash_sync
    return compute_file_hash_sync
```

直接 `patch("cache_manager.compute_file_hash_sync")` 无效，因为模块层面没有这个属性。

**解决**：Patch 返回 mock 函数的 `_import_compute_file_hash_sync`：
```python
mock_hash_fn = MagicMock(return_value="mockhash")
with patch("cache_manager._import_compute_file_hash_sync", return_value=mock_hash_fn):
    result = manager.get_cache_for_file_sync("/fake/path.safetensors")
```

### 坑 9：`sys.path.insert` 导致测试脆弱

**问题**：测试文件用 `sys.path.insert(0, ...)` 动态添加路径，在不同目录下运行测试可能失败。

**建议**：使用 `pytest` 的 `pythonpath` 配置或相对导入，避免硬编码绝对路径。

### 坑 10：Async Mock 测试的 event loop

**问题**：使用 `asyncio.get_event_loop().run_until_complete()` 在 Python 3.10+ 已弃用。

**解决**：使用 `asyncio.run(coro)`：
```python
def _run_async(coro):
    return asyncio.run(coro)
```

### 坑 11：Mock 测试只验证了 mock 行为

**问题**：`test_load_lora_with_info_returns_trigger_words_and_json` 等测试 mock 了 `load_lora` 和 `cache_manager`，没有验证真实的继承链是否工作。

**解决**：添加集成式测试验证继承关系：
```python
def test_inherits_lora_loader(self):
    from nodes import LoraLoader
    assert issubclass(KaiCivitaiLoRALoader, LoraLoader)
```

---

## 5. 缓存设计

### 坑 12：Hash 缓存永不过期

**问题**：`_hash_cache` 用文件路径作为 key，用户替换 LoRA 文件后仍返回旧 hash。

**解决**：将文件修改时间 (mtime) 加入缓存键：
```python
mtime = os.path.getmtime(path)
cache_key = f"{path}:{mtime}"
if cache_key in _hash_cache:
    return _hash_cache[cache_key]
```

### 坑 13：前端图片缓存无限制增长

**问题**：`_imageCache` 是简单对象，用户浏览大量 LoRA 后内存无限增长。

**解决**：实现 LRU 缓存（最大 50 条）：
```javascript
const MAX_IMAGE_CACHE = 50;
const _imageCacheKeys = [];
const _imageCache = {};

function _setImageCache(key, img) {
    const existingIdx = _imageCacheKeys.indexOf(key);
    if (existingIdx >= 0) {
        _imageCacheKeys.splice(existingIdx, 1);
    } else if (_imageCacheKeys.length >= MAX_IMAGE_CACHE) {
        const oldest = _imageCacheKeys.shift();
        delete _imageCache[oldest];
    }
    _imageCacheKeys.push(key);
    _imageCache[key] = img;
}
```

### 坑 14：下载图片一次性读入内存

**问题**：`await response.read()` 将整个图片加载到内存，大图片或多个并发下载会爆内存。

**解决**：流式写入：
```python
with open(dest_path, "wb") as f:
    async for chunk in response.content.iter_chunked(8192):
        f.write(chunk)
```

---

## 6. ComfyUI 集成

### 坑 15：PromptServer 导入失败导致模块无法加载

**问题**：`__init__.py` 在模块导入时直接 `from server import PromptServer`，在测试环境或 ComfyUI 未启动时会失败。

**解决**：包装为 try/except，延迟注册路由：
```python
try:
    from server import PromptServer
    server_available = True
except ImportError:
    server_available = False

if server_available:
    @PromptServer.instance.routes.post("/kai/civitai/fetch")
    async def fetch_civitai_info(request):
        ...
```

### 坑 16：Node FUNCTION 在 worker 线程中运行

**问题**：ComfyUI 的节点 `FUNCTION` 方法在 worker 线程中同步执行，不能调用 `asyncio` 的异步 API。

**解决**：提供同步版本的哈希函数 `compute_file_hash_sync()`，供节点执行路径使用：
```python
def compute_file_hash_sync(path: str) -> str:
    if path in _hash_cache:
        return _hash_cache[path]
    return _hash_file(path)
```

### 坑 17：节点不应在运行时触发网络请求

**问题**：节点执行时不应阻塞等待 Civitai API 响应（可能导致图执行卡死）。

**解决**：节点只读取本地缓存。网络获取由前端按钮触发，通过 HTTP 路由异步完成：
```python
def load_lora_with_info(self, model, clip, lora_name, ...):
    model_out, clip_out = self.load_lora(...)  # 正常加载 LoRA
    cache = cache_manager.get_cache_for_file_sync(lora_path)  # 只读本地缓存
    ...
```

---

## 7. 前端开发

### 坑 18：resp.ok 检查缺失

**问题**：前端直接调用 `resp.json()`，如果服务器返回 500 且 body 是 HTML，`json()` 会抛异常，进入 catch 块显示"Network unavailable"，误导用户。

**解决**：先检查 `resp.ok`：
```javascript
if (!resp.ok) {
    const text = await resp.text();
    logMessage(node, `Server error: ${resp.status}`);
    return;
}
const data = await resp.json();
```

### 坑 19：onConfigure 状态残留

**问题**：`onConfigure` 中使用 `this.civitai_nsfw_unblurred || {}` 保留了旧状态，加载新工作流时 NSFW 去模糊状态错误继承。

**解决**：始终重置为全新状态：
```javascript
this.civitai_nsfw_unblurred = {};  // 不是从 o 读取
```

### 坑 20：缺少 onRemoved 清理

**问题**：节点被删除时，进行中的 fetch 和缓存的图片不会清理。

**解决**：添加 `onRemoved` 钩子：
```javascript
const onRemoved = nodeType.prototype.onRemoved;
nodeType.prototype.onRemoved = function() {
    if (this.civitai_abortController) {
        this.civitai_abortController.abort();
    }
    // 清理该节点的图片缓存
    if (this.civitai_cache?.hash) {
        const hash = this.civitai_cache.hash;
        for (let i = _imageCacheKeys.length - 1; i >= 0; i--) {
            if (_imageCacheKeys[i].startsWith(hash + "_")) {
                const key = _imageCacheKeys.splice(i, 1)[0];
                delete _imageCache[key];
            }
        }
    }
    return onRemoved?.apply(this, arguments);
};
```

### 坑 21：硬编码 API 路径

**问题**：前端多处硬编码 `/kai/civitai/fetch` 和 `/kai/civitai/image/...`，难以维护。

**解决**：提取常量：
```javascript
const API_BASE = "/kai/civitai";
fetch(`${API_BASE}/fetch`, ...)
img.src = `${API_BASE}/image/${hash}/${idx}`;
```

---

## 8. 通用经验

### TDD 流程的价值

- **先写测试，再写实现**：确保测试覆盖需求，而非事后补测试
- **运行失败的测试**：验证测试确实在检查目标功能（防止测试总是通过的假阳性）
- **审查循环**：Spec Review → Code Quality Review → Fix → Re-review 的模式非常有价值，发现了很多自己遗漏的问题

### 代码审查发现的关键问题

| 审查轮次 | 发现的问题 | 严重程度 |
|---------|-----------|---------|
| Chunk 1 | `_image_dir` 副作用、手动删除目录 bug、3.10 兼容性 | 中 |
| Chunk 2 | hash 缓存不过期、内存加载图片、异常断言过宽 | 中 |
| Chunk 3 | `except Exception` 过宽、triggerWords 类型未校验 | 中 |
| Chunk 4 | **Lock 位置错误导致并发失效** | **Critical** |
| Chunk 5 | 图片缓存泄露、resp.ok 缺失、缺少清理 | 中 |

### 工具链

- **Git Worktree**：隔离开发环境，避免污染主分支
- **Subagent 驱动开发**：每个任务分配给独立 agent，保持上下文清晰
- **pytest + asyncio**：Python 异步测试的标准组合
- **MagicMock + patch**：Python 单元测试的核心工具

### 设计决策

**同步 vs 异步哈希**：
- 异步版 `compute_file_hash()` → HTTP 路由使用（在事件循环中）
- 同步版 `compute_file_hash_sync()` → 节点执行使用（在 worker 线程中）
- 两者共享 `_hash_cache` 和 `_hash_file()` 核心逻辑

**Stale 缓存策略**：
- 节点执行返回缓存数据，即使已过期
- 前端"Refresh"按钮负责刷新过期数据
- 避免节点执行时阻塞网络请求

---

## 总结

本次开发最大的教训是：**并发代码必须极度谨慎**。`async with lock` 内部的 `finally` 清理看似合理，实际破坏了并发语义。这个问题在 spec review 和 self-review 中都没有发现，直到专门的 code quality review 才被指出。

另一个重要教训是：**边界情况往往比主流程更难正确实现**。路径遍历防护、时区兼容性、类型校验等"边缘"功能，如果处理不当会成为安全漏洞或 bug 的源头。

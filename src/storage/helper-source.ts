/** Fixed host-local Python helper. It deliberately has no removal operation. */
export const GENERATED_STORAGE_HELPER = String.raw`
import ctypes, errno, fcntl, grp, json, os, pwd, re, stat, sys, time

MAX_SAFE = 9007199254740991
ROOT_MARK = '.postbox-owner'
POOL_MARK = '.postbox-pool'
LOCK = '.postbox-lock'
UID = os.geteuid()
GID = os.getegid()
def _is_private_gid():
    try:
        user = pwd.getpwuid(UID)
        group = grp.getgrgid(GID)
        return (
            group.gr_name == user.pw_name
            and all(member == user.pw_name for member in group.gr_mem)
            and all(entry.pw_uid == UID for entry in pwd.getpwall() if entry.pw_gid == GID)
        )
    except KeyError:
        return False
PRIVATE_GID = _is_private_gid()
NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
DIRECTORY = getattr(os, 'O_DIRECTORY', 0)
CLOEXEC = getattr(os, 'O_CLOEXEC', 0)
NOATIME = getattr(os, 'O_NOATIME', 0)
READ_SCAN = False
if not NOFOLLOW or not DIRECTORY or os.open not in os.supports_dir_fd or os.stat not in os.supports_dir_fd or os.mkdir not in os.supports_dir_fd:
    raise RuntimeError('UNSUPPORTED_PLATFORM')

class Refused(Exception):
    pass

def fail(code):
    raise Refused(code)

def valid_uuid(x):
    return isinstance(x, str) and re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', x) is not None

def valid_pool(x):
    return isinstance(x, str) and re.fullmatch(r'pool-[0-9a-f]{64}', x) is not None

def valid_id(x):
    return isinstance(x, str) and 0 < len(x) <= 256 and not any(ord(c) < 32 for c in x)

def parts(path):
    if not isinstance(path, str) or not path.startswith('/') or '\x00' in path or len(path) > 4096:
        fail('INVALID_PATH')
    items = path.split('/')
    if '..' in items:
        fail('INVALID_PATH')
    return [x for x in items if x and x != '.']

def identity(s):
    return {'dev': str(s.st_dev), 'ino': str(s.st_ino), 'uid': s.st_uid}

def matches(s, expected):
    if not isinstance(expected, dict) or any(expected.get(k) != v for k, v in identity(s).items()):
        fail('IDENTITY_MISMATCH')

def same(a, b):
    return (a.st_dev, a.st_ino, a.st_uid, a.st_mode) == (b.st_dev, b.st_ino, b.st_uid, b.st_mode)

def verify_dir(s, private=False):
    if not stat.S_ISDIR(s.st_mode): fail('NOT_DIRECTORY')
    if private:
        if s.st_uid != UID or stat.S_IMODE(s.st_mode) != 0o700: fail('UNSAFE_DIRECTORY')
    elif s.st_uid not in (0, UID):
        fail('UNSAFE_ANCESTOR')
    elif (s.st_mode & 0o022) and not (s.st_mode & stat.S_ISVTX):
        if not (PRIVATE_GID and s.st_uid == UID and s.st_gid == GID and not (s.st_mode & 0o002)):
            fail('UNSAFE_ANCESTOR')

def open_dir_at(fd, name, private=False, parentdev=None):
    before = os.stat(name, dir_fd=fd, follow_symlinks=False)
    verify_dir(before, private)
    child = os.open(name, os.O_RDONLY | DIRECTORY | NOFOLLOW | CLOEXEC | (NOATIME if READ_SCAN and before.st_uid == UID else 0), dir_fd=fd)
    try:
        after = os.fstat(child)
        if not same(before, after): fail('DIRECTORY_CHANGED')
        if parentdev is not None and after.st_dev != parentdev: fail('MOUNT_CROSSING')
        return child
    except BaseException:
        os.close(child)
        raise

def verify_unprotected(fd):
    try:
        os.stat('.git', dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return
    fail('PROTECTED_GIT_ANCESTOR')

def open_ancestors(path, include_last=True, protect=False):
    names = parts(path)
    if not names: fail('INVALID_PATH')
    if protect and any(name in ('.git', '.ssh', 'thread-storage') for name in names):
        fail('PROTECTED_COMPONENT')
    fd = os.open('/', os.O_RDONLY | DIRECTORY | NOFOLLOW | CLOEXEC)
    try:
        selected = names if include_last else names[:-1]
        if protect: verify_unprotected(fd)
        for name in selected:
            new = open_dir_at(fd, name)
            os.close(fd)
            fd = new
            if protect: verify_unprotected(fd)
        return fd, names
    except BaseException:
        os.close(fd)
        raise

def path_anchors(path):
    names = parts(path)
    fd = os.open('/', os.O_RDONLY | DIRECTORY | NOFOLLOW | CLOEXEC)
    result = []
    try:
        first = os.fstat(fd)
        result.append(((first.st_dev, first.st_ino), tuple(names)))
        for index, name in enumerate(names):
            try:
                child = open_dir_at(fd, name)
            except FileNotFoundError:
                break
            os.close(fd)
            fd = child
            current = os.fstat(fd)
            result.append(((current.st_dev, current.st_ino), tuple(names[index + 1:])))
        return result
    finally:
        os.close(fd)

def path_contains(a, b):
    return len(a) <= len(b) and a == b[:len(a)]

def require_protection(req):
    root = req['rootPath']
    parts(root)
    roots = req.get('protectedRoots', [])
    if not isinstance(roots, list) or len(roots) > 128: fail('INVALID_PROTECTED_ROOTS')
    if not roots: return
    cwd = req.get('baseCwd')
    if not isinstance(cwd, str) or not cwd.startswith('/') or '\x00' in cwd: fail('INVALID_PROTECTED_ROOTS')
    root_actual = os.path.realpath(root)
    root_anchors = path_anchors(root_actual)
    for path in roots:
        if not isinstance(path, str) or not path or '\x00' in path or len(path) > 4096:
            fail('INVALID_PROTECTED_ROOTS')
        actual = os.path.realpath(path if path.startswith('/') else os.path.join(cwd, path))
        # A protected root of '/' forbids every possible allocation.
        if actual == '/': fail('PROTECTED_ROOT_OVERLAP')
        protected_anchors = path_anchors(actual)
        for root_id, root_tail in root_anchors:
            for protected_id, protected_tail in protected_anchors:
                if root_id == protected_id and (path_contains(root_tail, protected_tail) or path_contains(protected_tail, root_tail)):
                    fail('PROTECTED_ROOT_OVERLAP')

def recheck_parent(path, original):
    current, _ = open_ancestors(path, False, protect=True)
    try:
        if not same(os.fstat(original), os.fstat(current)): fail('ANCESTOR_CHANGED')
    finally:
        os.close(current)

def checked_file(fd, name, writable=False):
    before = os.stat(name, dir_fd=fd, follow_symlinks=False)
    if not stat.S_ISREG(before.st_mode) or before.st_uid != UID or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != 0o600:
        fail('UNSAFE_PROOF')
    f = os.open(name, (os.O_RDWR if writable else os.O_RDONLY) | NOFOLLOW | CLOEXEC | (NOATIME if READ_SCAN else 0), dir_fd=fd)
    try:
        after = os.fstat(f)
        if not same(before, after) or after.st_nlink != 1: fail('PROOF_CHANGED')
        return f
    except BaseException:
        os.close(f)
        raise

def create_proof(fd, name, content):
    f = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW | CLOEXEC, 0o600, dir_fd=fd)
    try:
        data = content.encode('ascii')
        if os.write(f, data) != len(data): fail('SHORT_WRITE')
        os.fsync(f)
    finally:
        os.close(f)

def verify_proof(fd, name, content):
    f = checked_file(fd, name)
    try:
        before = os.fstat(f)
        data = os.read(f, 128)
        after = os.fstat(f)
        entry = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if not same(before, after) or not same(after, entry) or before.st_size != after.st_size or data != content.encode('ascii'):
            fail('OWNER_MISMATCH')
    finally:
        os.close(f)

def lock_root(fd):
    f = checked_file(fd, LOCK, True)
    try:
        fcntl.flock(f, fcntl.LOCK_EX)
        if os.read(f, 128) != b'postbox-lock-v1': fail('LOCK_CHANGED')
        s = os.fstat(f)
        current = os.stat(LOCK, dir_fd=fd, follow_symlinks=False)
        if not same(s, current) or s.st_nlink != 1: fail('LOCK_CHANGED')
        return f
    except BaseException:
        os.close(f)
        raise

def rooted(path, nonce, expected=None, create=False):
    if not valid_uuid(nonce): fail('INVALID_NONCE')
    parent, names = open_ancestors(path, False, protect=True)
    name = names[-1]
    try:
        created = False
        if create and expected is None:
            recheck_parent(path, parent)
            try:
                os.mkdir(name, 0o700, dir_fd=parent)
                created = True
            except FileExistsError:
                pass
        root = open_dir_at(parent, name, True, os.fstat(parent).st_dev)
        try:
            verify_unprotected(root)
            if fd_mount(root) != fd_mount(parent): fail('MOUNT_CROSSING')
            if expected is not None: matches(os.fstat(root), expected)
            if created:
                create_proof(root, ROOT_MARK, nonce)
                create_proof(root, LOCK, 'postbox-lock-v1')
                os.fsync(root)
                os.fsync(parent)
            verify_proof(root, ROOT_MARK, nonce)
            return root, parent, names, created
        except BaseException:
            os.close(root)
            raise
    except BaseException:
        os.close(parent)
        raise

def ensure(req):
    path, nonce, name, pn = req['rootPath'], req['ownerNonce'], req['relativeName'], req['poolNonce']
    if not valid_pool(name) or not valid_uuid(pn): fail('INVALID_POOL')
    require_protection(req)
    root, parent, names, _ = rooted(path, nonce, req.get('expectedRoot'), True)
    try:
        lock = lock_root(root)
        try:
            recheck_parent(path, parent)
            require_protection(req)
            verify_unprotected(root)
            verify_proof(root, ROOT_MARK, nonce)
            if not same(os.fstat(root), os.stat(names[-1], dir_fd=parent, follow_symlinks=False)): fail('ROOT_CHANGED')
            created = False
            if req.get('expectedPool') is None:
                try:
                    os.mkdir(name, 0o700, dir_fd=root)
                    created = True
                except FileExistsError:
                    pass
            pool = open_dir_at(root, name, True, os.fstat(root).st_dev)
            try:
                if fd_mount(pool) != fd_mount(root): fail('MOUNT_CROSSING')
                if req.get('expectedPool') is not None: matches(os.fstat(pool), req['expectedPool'])
                if created:
                    create_proof(pool, POOL_MARK, pn)
                    os.fsync(pool)
                    os.fsync(root)
                verify_proof(pool, POOL_MARK, pn)
                if not same(os.fstat(pool), os.stat(name, dir_fd=root, follow_symlinks=False)): fail('POOL_CHANGED')
                recheck_parent(path, parent)
                require_protection(req)
                verify_unprotected(root)
                base = '/' + '/'.join(names)
                return {'root': dict(identity(os.fstat(root)), path=base), 'pool': identity(os.fstat(pool)), 'path': base + '/' + name}
            finally:
                os.close(pool)
        finally:
            os.close(lock)
    finally:
        os.close(root)
        os.close(parent)

def inspect(req):
    path, nonce, name, pn = req['rootPath'], req['ownerNonce'], req['relativeName'], req['poolNonce']
    if not valid_uuid(nonce) or not valid_pool(name) or not valid_uuid(pn): fail('INVALID_POOL')
    require_protection(req)
    mounts = mount_inventory()
    parent, names = open_ancestors(path, False, protect=True)
    base = '/' + '/'.join(names)
    poolpath = base + '/' + name
    parent_path = '/' + '/'.join(names[:-1])
    try:
        original_parent = os.fstat(parent)
        parent_mount = fd_mount(parent)
        def revalidate_parent():
            recheck_parent(path, parent)
            require_protection(req)
            if changing(original_parent, os.fstat(parent)) or fd_mount(parent) != parent_mount or mount_inventory() != mounts:
                fail('ANCESTOR_CHANGED')
        def missing_at(fd, entry):
            try:
                os.stat(entry, dir_fd=fd, follow_symlinks=False)
                return False
            except FileNotFoundError:
                return True
        if missing_at(parent, names[-1]):
            if req.get('expectedRoot') is not None or req.get('expectedPool') is not None: fail('EXPECTED_IDENTITY_MISSING')
            if crossing(base, mounts): fail('MOUNT_CROSSING')
            revalidate_parent()
            if not missing_at(parent, names[-1]): fail('ENTRY_CHANGED')
            return {'state':'absent', 'missing':'root', 'parent':dict(identity(original_parent), path=parent_path), 'path':poolpath}
        root = open_dir_at(parent, names[-1], True, original_parent.st_dev)
        try:
            verify_unprotected(root)
            if fd_mount(root) != parent_mount: fail('MOUNT_CROSSING')
            original_root = os.fstat(root)
            if req.get('expectedRoot') is not None: matches(original_root, req['expectedRoot'])
            verify_proof(root, ROOT_MARK, nonce)
            verify_proof(root, LOCK, 'postbox-lock-v1')
            root_identity = dict(identity(original_root), path=base)
            def revalidate_root():
                revalidate_parent()
                verify_unprotected(root)
                verify_proof(root, ROOT_MARK, nonce)
                verify_proof(root, LOCK, 'postbox-lock-v1')
                if changing(original_root, os.fstat(root)) or not same(os.fstat(root), os.stat(names[-1], dir_fd=parent, follow_symlinks=False)) or fd_mount(root) != parent_mount:
                    fail('ROOT_CHANGED')
            if missing_at(root, name):
                if req.get('expectedPool') is not None: fail('EXPECTED_IDENTITY_MISSING')
                if crossing(poolpath, mounts): fail('MOUNT_CROSSING')
                revalidate_root()
                if not missing_at(root, name): fail('ENTRY_CHANGED')
                return {'state':'absent', 'missing':'pool', 'parent':root_identity, 'root':root_identity, 'path':poolpath}
            pool = open_dir_at(root, name, True, original_root.st_dev)
            try:
                if fd_mount(pool) != parent_mount: fail('MOUNT_CROSSING')
                original_pool = os.fstat(pool)
                if req.get('expectedPool') is not None: matches(original_pool, req['expectedPool'])
                verify_proof(pool, POOL_MARK, pn)
                revalidate_root()
                verify_proof(pool, POOL_MARK, pn)
                if changing(original_pool, os.fstat(pool)) or not same(os.fstat(pool), os.stat(name, dir_fd=root, follow_symlinks=False)) or fd_mount(pool) != parent_mount:
                    fail('POOL_CHANGED')
                return {'state':'present', 'root':root_identity, 'pool':identity(original_pool), 'path':poolpath}
            finally:
                os.close(pool)
        finally:
            os.close(root)
    finally:
        os.close(parent)

def workspace(req):
    path = req['path']
    if not isinstance(path, str) or not path.startswith('/') or '\x00' in path or len(path) > 4096:
        fail('INVALID_PATH')
    initial = os.stat(path)
    actual = os.path.realpath(path)
    fd, names = open_ancestors(actual)
    try:
        s = os.fstat(fd)
        if s.st_uid != UID: fail('UNSAFE_WORKSPACE')
        if not same(initial, s) or not same(s, os.stat(path)) or os.path.realpath(path) != actual:
            fail('WORKSPACE_CHANGED')
        return dict(identity(s), path='/' + '/'.join(names))
    finally:
        os.close(fd)

class DarwinStatfs(ctypes.Structure):
    _fields_ = [('bsize',ctypes.c_uint32),('iosize',ctypes.c_int32),('blocks',ctypes.c_uint64),('bfree',ctypes.c_uint64),('bavail',ctypes.c_uint64),('files',ctypes.c_uint64),('ffree',ctypes.c_uint64),('fsid',ctypes.c_int32 * 2),('owner',ctypes.c_uint32),('type',ctypes.c_uint32),('flags',ctypes.c_uint32),('subtype',ctypes.c_uint32),('fstype',ctypes.c_char * 16),('mnton',ctypes.c_char * 1024),('mntfrom',ctypes.c_char * 1024),('flags_ext',ctypes.c_uint32),('reserved',ctypes.c_uint32 * 7)]

def fd_mount(fd):
    if sys.platform == 'darwin':
        lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
        fn = lib.fstatfs
        fn.argtypes = [ctypes.c_int, ctypes.POINTER(DarwinStatfs)]
        fn.restype = ctypes.c_int
        info = DarwinStatfs()
        if fn(fd, ctypes.byref(info)) != 0: fail('UNSUPPORTED_MOUNT_PROOF')
        name = os.fsdecode(info.mnton)
        if not name.startswith('/'): fail('UNSUPPORTED_MOUNT_PROOF')
        return (name, tuple(info.fsid))
    if sys.platform.startswith('linux'):
        with open('/proc/self/fdinfo/' + str(fd), 'rt', encoding='ascii') as src:
            rows = [line.split(':',1)[1].strip() for line in src if line.startswith('mnt_id:')]
        if len(rows) != 1 or not rows[0].isdigit(): fail('UNSUPPORTED_MOUNT_PROOF')
        return rows[0]
    fail('UNSUPPORTED_MOUNT_PROOF')

def mount_inventory():
    if sys.platform == 'darwin':
        lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
        fn = lib.getmntinfo
        fn.argtypes = [ctypes.POINTER(ctypes.POINTER(DarwinStatfs)), ctypes.c_int]
        fn.restype = ctypes.c_int
        ptr = ctypes.POINTER(DarwinStatfs)()
        count = fn(ctypes.byref(ptr), 2)
        if count <= 0 or count > 4096: fail('UNSUPPORTED_MOUNT_PROOF')
        result = []
        for i in range(count):
            p = os.fsdecode(ptr[i].mnton)
            if not p.startswith('/') or '\x00' in p: fail('UNSUPPORTED_MOUNT_PROOF')
            result.append((p.rstrip('/') or '/', tuple(ptr[i].fsid)))
    elif sys.platform.startswith('linux'):
        result = []
        with open('/proc/self/mountinfo', 'rb') as src:
            for index, line in enumerate(src):
                if index >= 4096 or len(line) > 16384: fail('UNSUPPORTED_MOUNT_PROOF')
                fields = line.split()
                if len(fields) < 10 or b'-' not in fields: fail('UNSUPPORTED_MOUNT_PROOF')
                path = re.sub(rb'\\([0-7]{3})', lambda m: bytes([int(m.group(1), 8)]), fields[4])
                p = os.fsdecode(path)
                if not p.startswith('/'): fail('UNSUPPORTED_MOUNT_PROOF')
                result.append((p.rstrip('/') or '/', fields[0].decode('ascii')))
    else:
        fail('UNSUPPORTED_MOUNT_PROOF')
    if '/' not in [p for p, _ in result] or len(set(result)) != len(result): fail('UNSUPPORTED_MOUNT_PROOF')
    return sorted(result)

def crossing(path, mounts):
    return any(p == path or p.startswith(path + '/') for p, _ in mounts)

def changing(a, b):
    return not same(a,b) or a.st_size != b.st_size or a.st_mtime_ns != b.st_mtime_ns or a.st_ctime_ns != b.st_ctime_ns or a.st_nlink != b.st_nlink

def scan(req):
    start = time.time_ns()
    limits = req['limits']
    deadline = time.monotonic() + limits['timeoutMs']/1000
    targets = req['targets']; known = req['knownPoolNames']
    if not isinstance(targets, list) or len(targets)>64 or not isinstance(known, list) or len(known)>4096: fail('INVALID_TARGETS')
    if len(set(known)) != len(known) or not all(valid_pool(x) for x in known): fail('INVALID_TARGETS')
    ids = set()
    for target in targets:
        if not valid_id(target.get('id')) or target['id'] in ids or target.get('relativeName') not in known or target['id'] != target['relativeName'][5:] or not valid_uuid(target.get('ownerNonce')): fail('INVALID_TARGETS')
        ids.add(target['id'])
    require_protection(req)
    root, parent, names, _ = rooted(req['rootPath'], req['ownerNonce'], req['rootIdentity'])
    try:
        verify_proof(root, LOCK, 'postbox-lock-v1')
        result = []
        root_mount = fd_mount(root)
        count = [0]
        def tick():
            count[0] += 1
            if count[0] > limits['maxEntries']: fail('ENTRY_LIMIT')
            if time.monotonic() > deadline: fail('TIME_LIMIT')
        base = '/' + '/'.join(names)
        global_issue = None
        try:
            mounts = mount_inventory()
            if any(p == base for p, _ in mounts): fail('MOUNT_CROSSING')
            before_root = os.fstat(root)
            with os.scandir(root) as entries:
                for entry in entries:
                    tick()
                    if entry.name not in (ROOT_MARK, LOCK) and entry.name not in known: fail('FOREIGN_ENTRY')
            if changing(before_root, os.fstat(root)): fail('ROOT_CHANGED')
        except (OSError, Refused, ValueError, UnicodeError):
            global_issue = 'ROOT_SCAN_INCOMPLETE'
            mounts = []
        if global_issue is not None and not targets: fail(global_issue)
        for target in targets:
            files = [0]; total = [0]
            error = global_issue
            try:
                if error: fail(error)
                poolpath = base + '/' + target['relativeName']
                if crossing(poolpath, mounts): fail('MOUNT_CROSSING')
                pool = open_dir_at(root, target['relativeName'], True, os.fstat(root).st_dev)
                try:
                    if fd_mount(pool) != root_mount: fail('MOUNT_CROSSING')
                    matches(os.fstat(pool), target['identity'])
                    verify_proof(pool, POOL_MARK, target['ownerNonce'])
                    def walk(fd, depth, path):
                        if depth > limits['maxDepth']: fail('DEPTH_LIMIT')
                        before = os.fstat(fd)
                        with os.scandir(fd) as entries:
                            for entry in entries:
                                tick()
                                if depth == 0 and entry.name == POOL_MARK: continue
                                s = os.stat(entry.name, dir_fd=fd, follow_symlinks=False)
                                childpath = path + '/' + entry.name
                                if crossing(childpath, mounts): fail('MOUNT_CROSSING')
                                if s.st_dev != before.st_dev or s.st_uid != UID: fail('UNSAFE_ENTRY')
                                if stat.S_ISDIR(s.st_mode):
                                    child = open_dir_at(fd, entry.name, False, before.st_dev)
                                    try:
                                        if fd_mount(child) != root_mount: fail('MOUNT_CROSSING')
                                        walk(child, depth+1, childpath)
                                    finally: os.close(child)
                                elif stat.S_ISREG(s.st_mode) and s.st_nlink == 1:
                                    f = os.open(entry.name, os.O_RDONLY | NOFOLLOW | CLOEXEC | getattr(os, 'O_NONBLOCK', 0), dir_fd=fd)
                                    try:
                                        if fd_mount(f) != root_mount: fail('MOUNT_CROSSING')
                                        a = os.fstat(f)
                                        b = os.stat(entry.name, dir_fd=fd, follow_symlinks=False)
                                        if changing(s, a) or changing(a, b): fail('ENTRY_CHANGED')
                                        files[0] += 1; total[0] += a.st_size
                                        if total[0] > MAX_SAFE: fail('SIZE_LIMIT')
                                    finally: os.close(f)
                                else: fail('UNSAFE_ENTRY')
                        if changing(before, os.fstat(fd)): fail('DIRECTORY_CHANGED')
                    walk(pool, 0, poolpath)
                    if not same(os.fstat(pool), os.stat(target['relativeName'], dir_fd=root, follow_symlinks=False)): fail('POOL_CHANGED')
                finally:
                    os.close(pool)
                if mount_inventory() != mounts: fail('MOUNT_CHANGED')
            except (OSError, Refused, ValueError, UnicodeError) as exc:
                error = str(exc) if isinstance(exc, Refused) else 'SCAN_INCOMPLETE'
            result.append({'id': target['id'], 'logicalBytes': None if error else total[0], 'files': files[0], 'complete': error is None, **({'reason': error} if error else {})})
        if global_issue is None:
            try:
                recheck_parent(req['rootPath'], parent)
                require_protection(req)
                verify_unprotected(root)
                verify_proof(root, ROOT_MARK, req['ownerNonce'])
                verify_proof(root, LOCK, 'postbox-lock-v1')
                if changing(before_root, os.fstat(root)) or not same(os.fstat(root), os.stat(names[-1], dir_fd=parent, follow_symlinks=False)) or mount_inventory() != mounts:
                    fail('ROOT_CHANGED')
            except (OSError, Refused, ValueError, UnicodeError):
                if not result: fail('ROOT_SCAN_INCOMPLETE')
                for row in result:
                    row.update({'logicalBytes': None, 'complete': False, 'reason': 'ROOT_SCAN_INCOMPLETE'})
        try:
            v = os.fstatvfs(root); available = v.f_bavail * v.f_frsize
            if available < 0 or available > MAX_SAFE: available = None
        except OSError:
            available = None
        def iso(ns):
            from datetime import datetime, timezone
            return datetime.fromtimestamp(ns/1000000000, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
        return {'startedAt': iso(start), 'finishedAt': iso(time.time_ns()), 'availableBytes': available, 'pools': result}
    finally:
        os.close(root)
        os.close(parent)

try:
    request = json.load(sys.stdin)
    action = request.get('action')
    READ_SCAN = action in ('scan', 'inspect')
    if READ_SCAN and sys.platform.startswith('linux') and not NOATIME: fail('UNSUPPORTED_NOATIME')
    if action == 'workspace': output = workspace(request)
    elif action == 'ensure': output = ensure(request)
    elif action == 'inspect': output = inspect(request)
    elif action == 'scan': output = scan(request)
    else: fail('INVALID_ACTION')
    print(json.dumps({'ok': True, 'value': output}, separators=(',', ':')))
except (Refused, OSError, KeyError, TypeError, ValueError, OverflowError, UnicodeError) as exc:
    code = str(exc) if isinstance(exc, Refused) else 'FILESYSTEM_UNAVAILABLE'
    print(json.dumps({'ok': False, 'error': code[:80]}, separators=(',', ':')))
`;

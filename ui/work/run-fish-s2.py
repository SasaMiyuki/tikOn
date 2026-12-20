import ctypes as ffi
import json
import os
import sys
from contextlib import ExitStack
from pathlib import Path


def synthesize(library, model, tokenizer, directory, device):
    text = json.loads((directory / 'status.json').read_text(encoding='utf-8'))['text']
    output = directory / 'result.wav'
    pointer, integer, string = ffi.c_void_p, ffi.c_int, ffi.c_char_p
    with os.add_dll_directory(str(library.parent)), ExitStack() as cleanup:
        api = ffi.CDLL(str(library))

        def bind(name, returns, *arguments):
            function = getattr(api, name)
            function.restype = returns
            function.argtypes = arguments
            return function

        def allocate(name):
            result = bind(f'AllocS2{name}', pointer)()
            if not result:
                raise RuntimeError(f'Fish Audio could not allocate {name}')
            cleanup.callback(bind(f'ReleaseS2{name}', None, pointer), result)
            return result

        pipeline = allocate('Pipeline')
        params = allocate('GenerateParams')
        initialize = bind('InitializeS2PipelineFromFiles', integer, pointer, string, string,
                          integer, integer, integer, integer)
        backend = 0 if device == 'vulkan' else -1
        if initialize(pipeline, str(model).encode(), str(tokenizer).encode(),
                      0 if backend == 0 else -1, backend, -1, 0) != 1:
            raise RuntimeError(f'Fish Audio initialization failed on {device}')
        set_params = bind('InitializeS2GenerateParams', integer, pointer, integer, ffi.c_float,
                          ffi.c_float, integer, integer, integer, integer)
        set_params(params, 1024, 0.8, 0.8, 30, 0, 0, 1)
        run = bind('S2Synthesize', integer, pointer, pointer, pointer, pointer, ffi.POINTER(integer),
                   string, string, string, string, ffi.POINTER(integer))
        samples = integer()
        if run(pipeline, params, None, None, None, None, None, text.encode(),
               str(output).encode(), ffi.byref(samples)) != 1 or not output.is_file():
            raise RuntimeError('Fish Audio did not produce a WAV file')


if __name__ == '__main__':
    library, model, tokenizer, directory, device = sys.argv[1:]
    synthesize(Path(library), Path(model), Path(tokenizer), Path(directory), device)

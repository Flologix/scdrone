#!/usr/bin/env bash
# Serve the commander's model on an OpenAI-compatible endpoint.
#
# --enable-auto-tool-choice + --tool-call-parser hermes is what makes vLLM emit
# `tool_calls` in the response rather than describing the call in prose. Qwen2.5
# instruct models use the hermes parser; a different model family needs a different
# parser and the agent loop will silently see zero tool calls if it is wrong.
#
# --gpu-memory-utilization 0.90 leaves headroom on a 12 GB card. --max-model-len caps
# the KV cache; raise it only if agent context actually needs it, because it trades
# directly against how much cache fits.
set -euo pipefail
cd "$(dirname "$0")/.."

MODEL=${SCDRONE_LLM_MODEL:-Qwen/Qwen2.5-7B-Instruct-AWQ}
PORT=${SCDRONE_LLM_PORT:-8009}

# The default HuggingFace cache on this machine (~/.cache/huggingface) is owned by root
# from an earlier sudo run, so a download into it fails with EACCES. Use a user-owned
# cache instead rather than chown-ing a system path out from under whatever created it.
export HF_HOME=${HF_HOME:-$HOME/.cache/scdrone-hf}

# flashinfer's sampler JIT-compiles a CUDA kernel at first use and needs nvcc, which is
# not installed here (the driver is, the toolkit is not). The PyTorch sampler needs no
# compiler and is not the bottleneck for our request shape — a few hundred tokens of
# tool-call JSON per turn.
export VLLM_USE_FLASHINFER_SAMPLER=${VLLM_USE_FLASHINFER_SAMPLER:-0}

exec .venv-vllm/bin/vllm serve "$MODEL" \
  --port "$PORT" \
  --quantization awq \
  --max-model-len 8192 \
  --gpu-memory-utilization 0.90 \
  --enable-auto-tool-choice \
  --tool-call-parser hermes

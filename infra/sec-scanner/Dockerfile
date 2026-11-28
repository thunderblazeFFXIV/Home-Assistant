FROM python:3.12-slim

ARG GITLEAKS_VERSION=8.24.2
ARG VACUUM_VERSION=0.16.10

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git tar \
    && rm -rf /var/lib/apt/lists/*

# Install Gitleaks
RUN ARCH="$(dpkg --print-architecture)" \
    && GL_ARCH="$( [ "$ARCH" = "arm64" ] && echo "arm64" || echo "x64" )" \
    && curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${GL_ARCH}.tar.gz" \
       | tar -xz -C /usr/local/bin gitleaks \
    && chmod +x /usr/local/bin/gitleaks

# Install Vacuum (OpenAPI linter)
RUN ARCH="$(dpkg --print-architecture)" \
    && VAC_ARCH="$( [ "$ARCH" = "arm64" ] && echo "arm64" || echo "x86_64" )" \
    && curl -fsSL "https://github.com/daveshanley/vacuum/releases/download/v${VACUUM_VERSION}/vacuum_${VACUUM_VERSION}_linux_${VAC_ARCH}.tar.gz" \
       | tar -xz -C /usr/local/bin vacuum \
    && chmod +x /usr/local/bin/vacuum

# Install FastAPI + Uvicorn + Semgrep
RUN pip install --no-cache-dir fastapi uvicorn[standard] python-multipart semgrep

WORKDIR /app
COPY app.py /app/app.py

EXPOSE 8090
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8090"]

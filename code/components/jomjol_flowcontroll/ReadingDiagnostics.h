#pragma once

#include <string>

class ClassFlowControll;
class ClassFlowAlignment;
class ClassFlowCNNGeneral;

namespace ReadingDiagnostics {
    const char *capturePath();
    void beginRound();
    void finishRound(const std::string &time, ClassFlowControll &flow,
                     ClassFlowAlignment *alignment, ClassFlowCNNGeneral *digits,
                     ClassFlowCNNGeneral *analog);
}
